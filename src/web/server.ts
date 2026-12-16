import {createServer, type IncomingMessage, type ServerResponse} from 'node:http'
import {mkdirSync, promises as fs} from 'node:fs'
import {extname, join, normalize, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import QRCode from 'qrcode'
import {DateTime} from 'luxon'
import {and, eq, isNull} from 'drizzle-orm'
import type {IpcChannel} from '@shared/ipc/contract'
import {type ApiSurface, isChannelExposed, requiresDmzToken} from '@shared/ipc/exposure'
import {openDatabase} from '@main/db/client'
import {calendars} from '@main/db/schema'
import {createSettingsService} from '@main/services/settingsService'
import {createPeopleService} from '@main/services/peopleService'
import {createCalendarService} from '@main/services/calendarService'
import {createEventService} from '@main/services/eventService'
import {createWeatherService} from '@main/services/weatherService'
import {createAuthService} from '@main/services/authService'
import {createChoresService} from '@main/services/choresService'
import {createRewardsService} from '@main/services/rewardsService'
import {createListsService} from '@main/services/listsService'
import {createMealsService} from '@main/services/mealsService'
import {createRssService} from '@main/services/rssService'
import {createBirdNetService} from '@main/services/birdnetService'
import {createIcsSync} from '@main/sync/icsSync'
import {AppError} from '@main/services/errors'
import {buildChannelTable, dispatch, type Services} from '@main/ipc/core'
import {createCompanionTokens} from '@main/companion/companionTokens'
import {resolveBestLanIp} from '@main/companion/lanAddress'

const MAX_BODY_BYTES = 512 * 1024
const DEFAULT_DMZ_RATE_LIMIT_PER_MIN = 120
const DEFAULT_DMZ_RATE_LIMIT_WINDOW_MS = 60_000
const ICS_REFRESH_MS = 15 * 60 * 1000
const MIME: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2'
}

function unsupported(feature: string): never {
    throw new AppError('UNSUPPORTED', `${feature} is not available in web mode`)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
    res.end(JSON.stringify(body))
}

function isLoopbackIp(ip: string): boolean {
    const normalized = ip.replace(/^::ffff:/, '')
    return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost'
}

function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolveBody) => {
        let size = 0
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY_BYTES) {
                resolveBody(null)
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
        req.on('error', () => resolveBody(null))
    })
}

async function serveStatic(staticRoot: string, res: ServerResponse, urlPath: string): Promise<void> {
    const clean = normalize(decodeURIComponent(urlPath.split('?')[0])).replace(/^(\.\.[/\\])+/, '')
    let filePath = join(staticRoot, clean)
    if (!filePath.startsWith(staticRoot + sep) && filePath !== staticRoot) {
        res.writeHead(403).end()
        return
    }
    if (urlPath === '/' || urlPath === '') filePath = join(staticRoot, 'index.html')
    let data: Buffer
    try {
        data = await fs.readFile(filePath)
    } catch {
        if (extname(filePath) === '') {
            try {
                data = await fs.readFile(join(staticRoot, 'index.html'))
                filePath = 'index.html'
            } catch {
                res.writeHead(404).end('Not found')
                return
            }
        } else {
            res.writeHead(404).end('Not found')
            return
        }
    }
    const ext = extname(filePath) || '.html'
    const headers: Record<string, string> = {'Content-Type': MIME[ext] ?? 'application/octet-stream'}
    if (ext === '.html') {
        headers['Cache-Control'] = 'no-store'
        headers['Content-Security-Policy'] =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:"
    } else if (clean.includes('assets')) {
        headers['Cache-Control'] = 'public, max-age=31536000, immutable'
    } else {
        headers['Cache-Control'] = 'no-cache'
    }
    res.writeHead(200, headers)
    res.end(data)
}

export interface WebHttpServerDeps {
    staticRoot: string
    version: string
    surface: ApiSurface
    rpcDispatch: (channel: IpcChannel, payload: unknown) => Promise<unknown>
    issuePairingUrl?: () => { url: string }
    verifyToken?: (token: string) => boolean
    dmz?: {
        allowedOrigins: string[]
        rateLimitMax: number
        rateLimitWindowMs: number
        allowOpenPairing: boolean
        serveCompanionUi: boolean
        companionStaticRoot: string
        onSecurityEvent?: (event: {
            kind: 'invalid_origin' | 'rate_limited' | 'unauthorized';
            ip: string;
            path: string
        }) => void
    }
}

export function createWebHttpServer(deps: WebHttpServerDeps) {
    const dmzState = new Map<string, { count: number; windowStart: number }>()
    const dmzAllowedOrigins = new Set((deps.dmz?.allowedOrigins ?? []).filter((o) => o.length > 0))
    const dmzRateLimitMax = deps.dmz?.rateLimitMax ?? DEFAULT_DMZ_RATE_LIMIT_PER_MIN
    const dmzRateLimitWindowMs = deps.dmz?.rateLimitWindowMs ?? DEFAULT_DMZ_RATE_LIMIT_WINDOW_MS
    const dmzAllowOpenPairing = deps.dmz?.allowOpenPairing ?? false
    const dmzServeCompanionUi = deps.dmz?.serveCompanionUi ?? false
    const dmzCompanionStaticRoot = deps.dmz?.companionStaticRoot ?? deps.staticRoot

    function getIp(req: IncomingMessage): string {
        return req.socket.remoteAddress ?? 'unknown'
    }

    function emitSecurityEvent(
        kind: 'invalid_origin' | 'rate_limited' | 'unauthorized',
        req: IncomingMessage
    ): void {
        deps.dmz?.onSecurityEvent?.({kind, ip: getIp(req), path: req.url ?? '/'})
    }

    function dmzOriginAllowed(req: IncomingMessage): boolean {
        if (dmzAllowedOrigins.size === 0) return true
        const origin = req.headers.origin
        return typeof origin !== 'string' ? false : dmzAllowedOrigins.has(origin)
    }

    function setDmzCors(res: ServerResponse, req: IncomingMessage): void {
        if (dmzAllowedOrigins.size === 0) return
        const origin = req.headers.origin
        if (typeof origin !== 'string' || !dmzAllowedOrigins.has(origin)) return
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
        res.setHeader('Vary', 'Origin')
    }

    function setApiSecurityHeaders(res: ServerResponse): void {
        res.setHeader('X-Content-Type-Options', 'nosniff')
        res.setHeader('X-Frame-Options', 'DENY')
        res.setHeader('Referrer-Policy', 'no-referrer')
    }

    function dmzRateLimited(req: IncomingMessage): boolean {
        if (deps.surface !== 'dmz') return false
        const ip = getIp(req)
        const now = Date.now()
        const entry = dmzState.get(ip)
        if (!entry || now - entry.windowStart > dmzRateLimitWindowMs) {
            dmzState.set(ip, {count: 1, windowStart: now})
            return false
        }
        entry.count += 1
        return entry.count > dmzRateLimitMax
    }

    return createServer((req, res) => {
        if (deps.surface === 'dmz') {
            setApiSecurityHeaders(res)
            setDmzCors(res, req)
        }
        const url = req.url ?? '/'
        if (url === '/api/health' && req.method === 'GET') {
            sendJson(res, 200, {app: 'openskylight-web', version: deps.version})
            return
        }
        const pathOnly = url.split('?')[0]
        if (pathOnly === '/api/pairing-url' || pathOnly === '/api/pairing-qr.svg') {
            if (req.method !== 'GET') {
                sendJson(res, 405, {ok: false, error: {code: 'METHOD', message: 'GET only'}})
                return
            }
            // This mints a real bearer token — only local SSH/terminal callers may use it.
            if (!isLoopbackIp(getIp(req))) {
                sendJson(res, 403, {ok: false, error: {code: 'FORBIDDEN', message: 'Local access only'}})
                return
            }
            if (!deps.issuePairingUrl) {
                sendJson(res, 404, {ok: false, error: {code: 'NOT_FOUND', message: 'Pairing unavailable'}})
                return
            }
            void (async () => {
                try {
                    const {url: pairingUrl} = deps.issuePairingUrl!()
                    if (pathOnly === '/api/pairing-qr.svg') {
                        const svg = await QRCode.toString(pairingUrl, {type: 'svg', width: 512, margin: 2})
                        res.writeHead(200, {
                            'Content-Type': 'image/svg+xml',
                            'Cache-Control': 'no-store',
                            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'"
                        })
                        res.end(svg)
                        return
                    }
                    sendJson(res, 200, {url: pairingUrl})
                } catch (err) {
                    sendJson(res, 500, {
                        ok: false,
                        error: {code: 'PAIRING_FAILED', message: err instanceof Error ? err.message : 'Could not mint pairing URL'}
                    })
                }
            })()
            return
        }
        const rpcMatch = url.match(/^\/api\/rpc\/([^/?]+)$/)
        if (rpcMatch) {
            if (req.method === 'OPTIONS') {
                if (deps.surface === 'dmz' && !dmzOriginAllowed(req)) {
                    emitSecurityEvent('invalid_origin', req)
                    sendJson(res, 403, {ok: false, error: {code: 'FORBIDDEN', message: 'Origin not allowed'}})
                    return
                }
                res.writeHead(204).end()
                return
            }
            if (req.method !== 'POST') {
                sendJson(res, 405, {ok: false, error: {code: 'METHOD', message: 'POST only'}})
                return
            }
            void (async () => {
                if (deps.surface === 'dmz' && !dmzOriginAllowed(req)) {
                    emitSecurityEvent('invalid_origin', req)
                    sendJson(res, 403, {ok: false, error: {code: 'FORBIDDEN', message: 'Origin not allowed'}})
                    return
                }
                if (dmzRateLimited(req)) {
                    emitSecurityEvent('rate_limited', req)
                    sendJson(res, 429, {ok: false, error: {code: 'RATE_LIMITED', message: 'Too many requests'}})
                    return
                }
                const body = await readBody(req)
                if (body === null) {
                    sendJson(res, 413, {ok: false, error: {code: 'TOO_LARGE', message: 'Request too large'}})
                    return
                }
                let payload: unknown
                try {
                    payload = body.trim() === '' ? undefined : JSON.parse(body)
                } catch {
                    sendJson(res, 400, {ok: false, error: {code: 'INVALID', message: 'Body must be JSON'}})
                    return
                }
                const channel = decodeURIComponent(rpcMatch[1]) as IpcChannel
                if (!isChannelExposed(channel, deps.surface)) {
                    sendJson(res, 404, {ok: false, error: {code: 'NOT_FOUND', message: 'Unknown channel'}})
                    return
                }
                if (deps.surface === 'dmz' && channel === 'companion:issueToken' && !dmzAllowOpenPairing) {
                    sendJson(res, 404, {ok: false, error: {code: 'NOT_FOUND', message: 'Unknown channel'}})
                    return
                }
                if (deps.surface === 'dmz' && requiresDmzToken(channel)) {
                    const auth = req.headers.authorization ?? ''
                    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
                    if (!deps.verifyToken?.(token)) {
                        emitSecurityEvent('unauthorized', req)
                        sendJson(res, 401, {ok: false, error: {code: 'UNAUTHORIZED', message: 'Not paired'}})
                        return
                    }
                }
                const result = await deps.rpcDispatch(channel, payload)
                sendJson(res, 200, result)
            })()
            return
        }
        if (url.startsWith('/api/')) {
            sendJson(res, 404, {ok: false, error: {code: 'NOT_FOUND', message: 'Unknown endpoint'}})
            return
        }
        if (req.method !== 'GET') {
            res.writeHead(405).end()
            return
        }
        if (deps.surface === 'dmz') {
            if (dmzServeCompanionUi) {
                void serveStatic(dmzCompanionStaticRoot, res, url)
                return
            }
            res.writeHead(404).end('Not found')
            return
        }
        // LAN mode: serve the companion (phone) web app by default.
        void serveStatic(dmzCompanionStaticRoot, res, url)
    })
}

export async function main(): Promise<void> {
    const dataDir = process.env.OSL_DATA_DIR ?? join(process.cwd(), 'data')
    mkdirSync(dataDir, {recursive: true})
    const dbPath = process.env.OSL_DB_PATH ?? join(dataDir, 'openskylight.db')
    const staticRoot = resolve(process.env.OSL_WEB_ROOT ?? join(process.cwd(), 'out/web'))
    const companionStaticRoot = resolve(process.env.OSL_DMZ_COMPANION_WEB_ROOT ?? join(process.cwd(), 'out/companion'))
    const port = Number(process.env.PORT ?? '8420')
    const dmzPort = Number(process.env.OSL_DMZ_PORT ?? '0')
    const dmzAllowedOrigins = (process.env.OSL_DMZ_ALLOWED_ORIGINS ?? '')
        .split(',')
        .map((o) => o.trim())
        .filter((o) => o.length > 0)
    const dmzRateLimitPerMin = Number(process.env.OSL_DMZ_RATE_LIMIT_PER_MIN ?? DEFAULT_DMZ_RATE_LIMIT_PER_MIN)
    const dmzAllowOpenPairing = process.env.OSL_DMZ_ALLOW_OPEN_PAIRING === '1'
    const dmzServeCompanionUi = process.env.OSL_DMZ_SERVE_COMPANION_UI === '1'

    const {db} = openDatabase(dbPath)
    const deviceTz = (): string => DateTime.local().zoneName ?? 'UTC'

    const settings = createSettingsService(db)
    const tokens = createCompanionTokens(settings)
    const chores = createChoresService(db, deviceTz)
    const icsSync = createIcsSync({db, deviceTz})
    const broadcast = (_channel: string, _payload: unknown): void => {
    }
    const pairBaseUrl = process.env.OSL_PAIR_BASE_URL?.trim() || null
    const pairApiBaseUrl = process.env.OSL_PAIR_API_BASE_URL?.trim() || null
    const resolvedLanIp = resolveBestLanIp()
    const autoPairBase = resolvedLanIp ? `http://${resolvedLanIp}:${port}/` : null
    const pairShellBase = `${(pairBaseUrl ?? autoPairBase ?? `http://localhost:${port}/`).replace(/\/$/, '')}/`
    const pairApiBase = `${(pairApiBaseUrl ?? pairShellBase).replace(/\/$/, '')}/`
    if (!pairBaseUrl && !resolvedLanIp) {
        console.warn('[web] No LAN IP detected for companion pairing; using localhost. Set OSL_PAIR_BASE_URL to override.')
    }

    function mintPairingUrl(): {url: string} {
        const token = tokens.issue()
        const url = `${pairShellBase}#t=${token}&api=${encodeURIComponent(pairApiBase)}`
        console.log('[web] Pairing URL:', url)
        if (pairShellBase.includes('localhost') || pairShellBase.includes('127.0.0.1')) {
            console.warn('[web] Pairing URL is localhost; phones cannot reach it. Set OSL_PAIR_BASE_URL to http://<pi-lan-ip>:8420/')
        }
        return {url}
    }

    let icsTimer: NodeJS.Timeout | null = null
    let icsInFlight: Promise<void> | null = null
    let icsState: 'idle' | 'syncing' | 'error' = 'idle'
    let icsLastError: string | null = null

    function pullIcsNow(): Promise<void> {
        if (icsInFlight) return icsInFlight
        icsState = 'syncing'
        icsLastError = null
        const run = (async () => {
            let anyChange = false
            try {
                const feeds = db
                    .select()
                    .from(calendars)
                    .where(and(eq(calendars.provider, 'ics'), isNull(calendars.deletedAt)))
                    .all()
                for (const cal of feeds) {
                    try {
                        anyChange = (await icsSync.pullFeed(cal)) || anyChange
                    } catch (err) {
                        const message = err instanceof Error ? err.message : 'feed failed'
                        icsLastError = message
                        db.update(calendars).set({syncError: message}).where(eq(calendars.id, cal.id)).run()
                    }
                }
            } finally {
                icsState = icsLastError ? 'error' : 'idle'
                if (anyChange) broadcast('push:dataChanged', {domain: 'events'})
            }
        })()
        icsInFlight = run.finally(() => {
            icsInFlight = null
        })
        return icsInFlight
    }

    const icsSyncManager = {
        start: (): void => {
            if (icsTimer) return
            setTimeout(() => void pullIcsNow(), 3_000)
            icsTimer = setInterval(() => void pullIcsNow(), ICS_REFRESH_MS)
        },
        stop: (): void => {
            if (icsTimer) clearInterval(icsTimer)
            icsTimer = null
        },
        syncNow: (): void => {
            void pullIcsNow()
        },
        getStatus: () => ({
            state: icsState,
            lastError: icsLastError,
            calendars: db
                .select()
                .from(calendars)
                .where(isNull(calendars.deletedAt))
                .all()
                .filter((c) => c.provider !== 'local')
                .map((c) => ({
                    id: c.id,
                    name: c.name,
                    provider: c.provider,
                    lastSyncedAt: c.lastSyncedAt,
                    syncError: c.syncError
                }))
        })
    }

    const services: Services = {
        settings,
        people: createPeopleService(db),
        calendars: createCalendarService(db),
        events: createEventService(db),
        googleAuth: {
            isConfigured: () => false,
            setCredentials: () => unsupported('Google OAuth setup'),
            connect: async () => unsupported('Google OAuth setup'),
            listAccounts: () => [],
            getAuthedClient: () => unsupported('Google OAuth setup'),
            markAuthError: () => undefined,
            disconnect: () => unsupported('Google OAuth setup')
        },
        googleSync: {
            listRemoteCalendars: async () => [],
            setCalendarSelected: () => unsupported('Google calendar sync'),
            pullCalendar: async () => false,
            api: () => unsupported('Google calendar sync')
        },
        icsSync,
        syncManager: icsSyncManager,
        weather: createWeatherService(settings),
        auth: createAuthService(settings),
        chores,
        rewards: createRewardsService(db, chores),
        lists: createListsService(db),
        meals: createMealsService(db),
        kiosk: {
            start: () => undefined,
            stop: () => undefined,
            listPhotos: () => [],
            pickFolder: async () => unsupported('Screensaver folder picker'),
            previewScreensaver: () => undefined,
            setLaunchOnStartup: () => undefined
        },
        updater: {
            start: () => undefined,
            quitAndInstall: () => unsupported('Auto-update install')
        },
        rss: createRssService(),
        camera: {
            list: () => [],
            add: () => unsupported('RTSP camera tiles'),
            remove: () => unsupported('RTSP camera tiles'),
            start: async () => unsupported('RTSP camera tiles'),
            stop: () => undefined,
            shutdown: () => undefined
        },
        birdnet: createBirdNetService(),
        companion: {
            applySettings: () => undefined,
            getStatus: () => ({
                running: true,
                port,
                urls: [pairShellBase],
                pairedCount: tokens.count(),
                lastError: null
            }),
            issueToken: () => mintPairingUrl(),
            unpairAll: () => tokens.revokeAll(),
            stop: () => undefined,
            shutdown: () => undefined
        }
    }
    const table = buildChannelTable(services, {
        version: process.env.npm_package_version ?? 'dev',
        platform: process.platform,
        zone: deviceTz()
    })

    const rpcDispatch = async (channel: IpcChannel, payload: unknown): Promise<unknown> => {
        const result = await dispatch(services, table, channel, payload, {gate: 'pin', broadcast})
        // The core handler starts a sync after ics:add; wait for it so the
        // renderer's follow-up fetch sees the new events.
        if (channel === 'ics:add') await pullIcsNow()
        return result
    }

    const server = createWebHttpServer({
        staticRoot,
        version: process.env.npm_package_version ?? 'dev',
        surface: 'lan',
        rpcDispatch,
        issuePairingUrl: mintPairingUrl,
        verifyToken: tokens.verify,
        dmz: {companionStaticRoot} as WebHttpServerDeps['dmz']
    })

    server.listen(port, '0.0.0.0', () => {
        console.log(`[web] OpenSkyLight serving on http://0.0.0.0:${port}`)
        console.log(`[web] Database: ${dbPath}`)
    })

    icsSyncManager.start()

    if (Number.isFinite(dmzPort) && dmzPort > 0) {
        const dmzServer = createWebHttpServer({
            staticRoot,
            version: process.env.npm_package_version ?? 'dev',
            surface: 'dmz',
            rpcDispatch,
            verifyToken: tokens.verify,
            dmz: {
                allowedOrigins: dmzAllowedOrigins,
                rateLimitMax: Number.isFinite(dmzRateLimitPerMin) && dmzRateLimitPerMin > 0 ? dmzRateLimitPerMin : 60,
                rateLimitWindowMs: DEFAULT_DMZ_RATE_LIMIT_WINDOW_MS,
                allowOpenPairing: dmzAllowOpenPairing,
                serveCompanionUi: dmzServeCompanionUi,
                companionStaticRoot,
                onSecurityEvent: (event) =>
                    console.warn(`[dmz-security] ${event.kind} ip=${event.ip} path=${event.path}`)
            }
        })
        dmzServer.listen(dmzPort, '0.0.0.0', () => {
            console.log(`[web] DMZ API serving on http://0.0.0.0:${dmzPort} (no static UI)`)
        })
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    void main()
}
