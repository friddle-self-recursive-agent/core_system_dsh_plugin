// routes/console-web.ts —— 控制台 Web 前端载体面（默认入口；旧 client 载体 v1 已退役）：
//   GET /core-console 与 /core-console/     → 壳页 HTML（预置 __CORE_CONSOLE_BASES__ 代理词位 + 容器）
//   GET /core-console/assets/*              → web/dist 构建产物（console.js/console.css 白名单静态面）
//   GET /core-console/v2[/]                 → 302 /core-console/（历史词形兼容，不再作为入口名）
// 2026-11-27 用户裁决：不再叫 v2——本面即默认控制台；v1（plugin/client 旧前端巨石）整体删除。
// 产物来源解析序：env CORE_CONSOLE_WEB_DIST → <仓根>/core_system/web/dist（workservice
// submodule 在插件仓根；2026-11-29 用户裁决 dist 不入库——submodule 路径须本地 `npm run
// build` 产出产物，env 指路可换构建面）。产物缺席=503 诚实词形（不冒充 404）。
// 鉴权同族 fail-closed：connection 栅栏缺席=401 拒全部；非 GET=405。
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendJson, type HttpReqLike, type HttpResLike } from '../http.ts'
import { CONSOLE_LEGACY_V2_PATH, CONSOLE_WEB_ASSETS_PREFIX } from '../config.ts'

// 测试面兼容重导出（test/console-web.test.ts 自本模块取词——常量真源=config.ts）。
export { CONSOLE_LEGACY_V2_PATH, CONSOLE_WEB_ASSETS_PREFIX }

/** 插件仓根（src/routes/ → ../../../ = 仓根；submodule core_system 在仓根非 package 目录）。 */
export function repoRoot(): string {
  return resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
}

/** web/dist 产物目录解析序：env 覆写 → submodule pin 面（<仓根>/core_system/web/dist）。缺席=null（诚实 503）。 */
export function resolveWebDistDir(): string | null {
  const candidates = [process.env.CORE_CONSOLE_WEB_DIST, join(repoRoot(), 'core_system', 'web', 'dist')]
  for (const dir of candidates) {
    if (!dir) continue
    const abs = resolve(dir)
    if (!existsSync(abs) || !statSync(abs).isDirectory()) continue
    if (!existsSync(join(abs, 'console.js'))) continue // 无产物=同缺席（目录存在但空）
    return abs
  }
  return null
}

/** 产物白名单：只放行构建器固定输出的两个文件名——零路径遍历面（basename 再校验双保险）。 */
const ASSET_WHITELIST: Record<string, string> = {
  'console.js': 'application/javascript; charset=utf-8',
  'console.css': 'text/css; charset=utf-8',
  /* #258：产物自证版本——esbuild 同步产出 dist/version.json（commit/buildTime/describe/assets）。
   * 不白名单它，线上就无法回答「这是哪一版前端」；与 dist 同目录、同 no-store 口径。 */
  'version.json': 'application/json; charset=utf-8',
}

/** 指纹产物名（#260 拆包后形态）：`console.<HASH>.js`、`boot.<hash>.js`、
 * `chunk-<name>.<HASH>.js`、`*.css`、`*.map`——单段文件名 + 扩展名词表。
 * 白名单仍 fail-closed：不含路径分隔符、不含 `..`、扩展名不在词表即 404
 * （与 cored /static 的「目录+扩展名」口径对齐，chunk 名不限定具体 hash 字符集）。 */
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(js|css|json|map)$/;
const CTYPE_BY_EXT: Record<string, string> = {
  js: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
};

/** 产物解析：返回 content-type + 是否可长缓存（指纹名=immutable；兼容别名/版本文件=no-store）。 */
function assetOf(name: string): { type: string; immutable: boolean } | null {
  const fixed = ASSET_WHITELIST[name];
  if (fixed) return { type: fixed, immutable: false };
  if (!ASSET_NAME.test(name) || name.includes('..')) return null;
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const type = CTYPE_BY_EXT[ext];
  if (!type) return null;
  return { type, immutable: true };
}

/** 壳页资产名：version.json 的 assets.js/css 优先（指纹名），缺席=兼容别名 + mtime 版本参数。 */
function assetNamesOf(dist: string | null): { js: string; css: string; hashed: boolean } {
  const fallback = { js: 'console.js', css: 'console.css', hashed: false }
  if (!dist) return fallback
  try {
    const meta = JSON.parse(readFileSync(join(dist, 'version.json'), 'utf8'))
    const js = typeof meta?.assets?.js === 'string' ? meta.assets.js : ''
    const css = typeof meta?.assets?.css === 'string' ? meta.assets.css : ''
    if (ASSET_NAME.test(js) && ASSET_NAME.test(css)) return { js, css, hashed: true }
  } catch { /* 无 version.json/坏载荷=别名兜底，不阻断壳页 */ }
  return fallback
}

function shellHtml(): string {
  // 资产版本参数=产物 mtime：上游公网反代（NPM）对同 URL 有缓存——重部署后 mtime 变化即击穿。
  const dist = resolveWebDistDir()
  const v = dist ? String(statSync(join(dist, 'console.js')).mtimeMs | 0) : '0'
  /* #260：优先用 dist/version.json 里的**指纹名**（console.<hash8>.js|css）——命名即版本，
   * 可长缓存；mtime 探针只作无 version.json 时的兼容兜底（旧产物/半构建）。 */
  const names = assetNamesOf(dist)
  const bases = `window.__CORE_CONSOLE_BASES__={api:'/core-console/api',ws:(location.protocol==='https:'?'wss://':'ws://')+location.host+'/core-console/ws',apply:'/core-console/apply',drafts:'/core-console/drafts'};`
  return '<!doctype html>\n<html lang="zh">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">\n' +
    '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%228%22 fill=%22%234d6bfe%22/%3E%3Ctext x=%2216%22 y=%2222%22 font-size=%2218%22 font-family=%22sans-serif%22 font-weight=%22700%22 fill=%22white%22 text-anchor=%22middle%22%3EC%3C/text%3E%3C/svg%3E">\n' +
    '<title>Core Console（核心控制台）</title>\n' +
    '<link rel="stylesheet" href="' + CONSOLE_WEB_ASSETS_PREFIX + '/' + names.css + (names.hashed ? '' : '?v=' + v) + '">\n' +
    '<script>' + bases + '</script>\n</head>\n<body>\n' +
    '<div data-core-console></div>\n' +
    '<script src="/core-console/chatfaces.js?v=' + v + '"></script>\n' +
    '<script src="' + CONSOLE_WEB_ASSETS_PREFIX + '/' + names.js + (names.hashed ? '' : '?v=' + v) + '"></script>\n</body>\n</html>\n'
}

/** 鉴权栅栏（fail-closed）：栅栏缺席=401 拒全部；在册=按宿主判定（undefined=放行）。 */
function gateStatus(req: HttpReqLike, reject?: (req: { headers: unknown }) => 401 | 403 | undefined): number | null {
  if (!reject) return 401
  const r = reject({ headers: req.headers })
  return r === undefined ? null : r
}

/** 壳页处理器工厂（opts.reject 在册=fail-closed 栅栏；opts 公开词形=omit opts.reject 键——
 * 以 in 判别区分「未声明栅栏（公开）」与「显式声明但缺席（fail-closed 401）」）。
 * 公开词形只用于静态壳页（/core-console 主入口——无数据面）；
 * 数据/写面（api/apply/drafts/ws）恒传真栅栏，缺席=401 词形不变。 */
export function createConsoleShellHandler(opts: { reject?: (req: { headers: unknown }) => 401 | 403 | undefined }) {
  const open = !('reject' in opts)
  return function consoleShellHandler(req: HttpReqLike, res: HttpResLike): void {
    const denied = open ? null : gateStatus(req, opts.reject)
    if (denied !== null) { res.statusCode = denied; res.end(); return }
    if ((req.method ?? 'GET') !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.end()
      return
    }
    if (!resolveWebDistDir()) {
      sendJson(res, 503, { error: 'web/dist 产物缺席（submodule 未 pin 构建面且 env CORE_CONSOLE_WEB_DIST 未指路）' })
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(shellHtml())
  }
}

/** 产物 handler：GET /core-console/assets/<file>（白名单双保险+no-store）。 */
export function createConsoleAssetHandler(opts: { reject?: (req: { headers: unknown }) => 401 | 403 | undefined }) {
  return function consoleAssetHandler(req: HttpReqLike, res: HttpResLike): void {
    const denied = gateStatus(req, opts.reject)
    if (denied !== null) { res.statusCode = denied; res.end(); return }
    if ((req.method ?? 'GET') !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.end()
      return
    }
    const target = new URL(String(req.url ?? '/'), 'http://localhost')
    const name = basename(decodeURIComponent(target.pathname.slice(CONSOLE_WEB_ASSETS_PREFIX.length)))
    const asset = assetOf(name)
    if (!asset) { sendJson(res, 404, { error: 'not found（产物白名单：console[.<hash8>].js/css、version.json）' }); return }
    const dir = resolveWebDistDir()
    if (!dir) { sendJson(res, 503, { error: 'web/dist 产物缺席' }); return }
    let body: Buffer
    try { body = readFileSync(join(dir, name)) } catch (e) {
      /* 名在白名单词表内但产物不存在 = 404（不是「服务不可用」——避免探测面把缺失暴露成 503，
       * 也让「未知名」与「已知但缺文件」同口径）。真读失败（EACCES 等）仍 503。 */
      const code = (e as { code?: string })?.code
      if (code === 'ENOENT') { sendJson(res, 404, { error: 'not found（产物不存在：' + name + '）' }); return }
      sendJson(res, 503, { error: 'web/dist 产物读取失败（' + name + '）' })
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', asset.type)
    /* #260：指纹名可长缓存（改一行=换名，旧名自然失效）；别名/版本文件仍 no-store。 */
    res.setHeader('cache-control', asset.immutable ? 'public, max-age=31536000, immutable' : 'no-store')
    res.end(body)
  }
}

/** 历史 /core-console/v2 词形兼容：302 → /core-console/（静态跳转无数据面，同壳公开口径）。 */
export function createConsoleLegacyRedirectHandler() {
  return function consoleLegacyRedirectHandler(req: HttpReqLike, res: HttpResLike): void {
    if ((req.method ?? 'GET') !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.end()
      return
    }
    res.statusCode = 302
    res.setHeader('location', '/core-console/')
    res.setHeader('cache-control', 'no-store')
    res.end()
  }
}

/** 装配（在 mountConsoleRoutes 内与既有路由同队列注册+清理）。
 * /core-console 与 /core-console/ 注册为同壳 200（壳页=静态只读 HTML 面无数据泄漏面）；
 * /core-console/assets/* 同族放行（同白名单同产物面）；/core-console/v2 仅兼容重定向。
 * 数据/写面（/core-console/api|apply|drafts|ws）鉴权面零改动。 */
export function mountConsoleWeb(
  webServer: { register(route: { kind: string; path: string; handler: (req: HttpReqLike, res: HttpResLike) => void }): () => void },
  reject: (req: { headers: unknown }) => 401 | 403 | undefined,
): Array<() => void> {
  const dist = resolveWebDistDir()
  console.error(`[core-system-diag] console-web mount dist=${dist ?? 'null'} root=${repoRoot()}`)
  if (!dist) return [] // 产物缺席=软出现零 console-web 面（不炸宿主；日志面由调用方 stderr 提示）
  const entries = readdirSync(dist)
  const haveAll = ['console.js', 'console.css'].every((f) => entries.includes(f))
  if (!haveAll) return []
  const out = [
    // 默认入口：无版本词形（公开壳页——静态只读 HTML 面无数据泄漏面；数据/写面栅栏零改动）。
    // 2026-12-01 用户令（#215 首页 console 化）：`/` 直达 console 工作台——根路径 302 到
  // /core-console/（dsh 原宿主页退到 /_dsh 或直接访问端口；此处只做入口重定向，不改鉴权）。
  webServer.register({
    kind: 'exact', path: '/',
    handler: (req: HttpReqLike, res: HttpResLike) => {
      // 带 Accept: text/html 的浏览器导航才重定向；API/探针请求（curl、healthz 类）保持原行为。
      const accept = String((req.headers && (req.headers as any).accept) || '');
      if (accept.includes('text/html')) {
        res.statusCode = 302;
        res.setHeader('Location', '/core-console/');
        res.end();
        return;
      }
      res.statusCode = 401;
      res.end();
    },
  }),
  webServer.register({ kind: 'exact', path: '/core-console', handler: createConsoleShellHandler({}) }),
    webServer.register({ kind: 'exact', path: '/core-console/', handler: createConsoleShellHandler({}) }),
    // 历史 v2 词形=302 兼容（2026-11-27 用户裁决：不再叫 v2，v1 删除）。
    webServer.register({ kind: 'exact', path: CONSOLE_LEGACY_V2_PATH, handler: createConsoleLegacyRedirectHandler() }),
    webServer.register({ kind: 'exact', path: CONSOLE_LEGACY_V2_PATH + '/', handler: createConsoleLegacyRedirectHandler() }),
    webServer.register({ kind: 'prefix', path: CONSOLE_WEB_ASSETS_PREFIX, handler: createConsoleAssetHandler({ reject }) }),
  ]
  console.error(`[core-system-diag] console-web registered=${out.length}`)
  return out
}
