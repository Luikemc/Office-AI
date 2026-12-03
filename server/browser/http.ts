// Rotas de /api/browser (o MCP do plugin mod/navegador). A trava de borda (porta local, Host e conexão pelo loopback,
// sem Origin) já foi conferida em http/app.ts; o guard já exigiu JSON nos POST.
//
//   POST /api/browser/abrir     {sessionId, url}                          → {ok, aba, texto}
//   POST /api/browser/navegar   {sessionId, tabId, url? | acao?}          → {ok, aba, texto}  (acao: voltar|avancar|recarregar)
//   POST /api/browser/ler       {sessionId, tabId, parte?}                → {ok, aba, texto}
//   POST /api/browser/rolar     {sessionId, tabId, direcao?, ref?, quanto?} → {ok, aba, texto}
//   POST /api/browser/clicar    {sessionId, tabId, ref, elemento}         → {ok, aba, texto}
//   POST /api/browser/clicar_ponto {sessionId, tabId, x, y, elemento?}    → {ok, aba, texto}
//   POST /api/browser/digitar   {sessionId, tabId, ref, texto, enviar?}   → {ok, aba, texto}
//   POST /api/browser/tecla     {sessionId, tabId, tecla, ref?, elemento?} → {ok, aba, texto}
//   POST /api/browser/selecionar {sessionId, tabId, ref, valores}         → {ok, aba, texto}
//   POST /api/browser/passar_mouse {sessionId, tabId, ref}                → {ok, aba, texto}
//   POST /api/browser/esperar   {sessionId, tabId, texto?, sumir?, ms?}   → {ok, aba, texto}
//   POST /api/browser/ver_tela  {sessionId, tabId, ref?}                  → {ok, aba, texto, imagem (base64), mimeType}
//   POST /api/browser/pedir_ajuda {sessionId, tabId, motivo}              → {ok, aba, texto}
//   POST /api/browser/enviar_arquivo {sessionId, tabId, ref, caminhos}    → {ok, aba, texto}
//   POST /api/browser/abas      {sessionId}                               → {ok, abas}
//   POST /api/browser/fechar    {sessionId, tabId}                        → {ok, fechada}
//   POST /api/browser/whatsapp_status {sessionId}                         → {ok, estado, texto}
//   POST /api/browser/whatsapp_enviar {sessionId, contato, texto}         → {ok, contato, confirmado, texto}
//   POST /api/browser/whatsapp_ler    {sessionId, contato, quantas?}      → {ok, contato, mensagens, texto}
//   GET  /api/browser/screenshot?sessionId=&tabId=                       → image/jpeg da aba (a mais nova sem tabId)
//   GET  /api/browser/tela                                                → image/jpeg da página do quadro, ou 204 se o Chrome ainda não abriu
//   POST /api/browser/tela      {tipo: click|tecla|texto|rolar|url|voltar|avancar|recarregar|dialogo, ...} → {ok: true}  (o quadro)
//   GET  /api/browser/config                                              → {ok, modo, sitesConfiaveis}
//   PUT  /api/browser/config    {modo?, sitesConfiaveis?}                 → {ok, modo, sitesConfiaveis}
//
// /api/browser/config e /api/browser/tela são as rotas daqui usadas pela página do escritório. O app.ts
// confere Host local, conexão pelo loopback e, no PUT, Origin ausente ou da mesma origem (o guard já exigiu JSON).
//
// Erros: {ok: false, code, error} (400 invalid, 404 not-found, 409 stale/not-ready/ambiguous, 403 denied, 429 too-many,
// 503 disabled, 500).
// Uma ação que espera a aprovação no escritório segura a requisição até a resposta (até APPROVAL_TIMEOUT_MS): o MCP
// usa node:http sem tempo limite. Se a conexão cair antes, o pedido sai do escritório e a ação não roda.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, readJson, sendJson } from '../http/app';
import { tr } from '../../shared/i18n';
import { errMsg, log } from '../log';
import { InvalidBrowserConfig } from './config';
import { BrowserError, type BrowserService, type QuadroAba } from './service';

const STATUS: Record<BrowserError['code'], number> = { invalid: 400, 'not-found': 404, stale: 409, denied: 403, 'too-many': 429, disabled: 503, failed: 500, 'not-ready': 409, ambiguous: 409 };

/** Cabeçalhos do aviso da página (alert, confirm, prompt) para o quadro desenhar por cima da foto. */
function dialogHeaders(d: { type: string; message: string } | undefined): Record<string, string> {
  if (!d || !/^(alert|confirm|prompt|beforeunload)$/.test(d.type)) return {};
  return { 'X-Page-Dialog': d.type, 'X-Page-Dialog-Message': encodeURIComponent(d.message) };
}

/** Lista de abas do quadro (título, sessão dona, qual está na foto). */
function tabHeader(abas: QuadroAba[]): Record<string, string> {
  if (!abas.length) return {};
  return { 'X-Page-Tabs': encodeURIComponent(JSON.stringify(abas)) };
}

const ACTIONS = new Set([
  'abrir',
  'navegar',
  'ler',
  'rolar',
  'clicar',
  'clicar_ponto',
  'digitar',
  'tecla',
  'selecionar',
  'passar_mouse',
  'esperar',
  'ver_tela',
  'pedir_ajuda',
  'enviar_arquivo',
  'abas',
  'fechar',
  'whatsapp_status',
  'whatsapp_enviar',
  'whatsapp_ler',
]);

type Rec = Record<string, unknown>;

function fail(res: ServerResponse, err: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return void res.destroy();
  if (err instanceof BrowserError) return sendJson(res, STATUS[err.code], { ok: false, code: err.code, error: err.message });
  if (err instanceof HttpError) return sendJson(res, err.status, { ok: false, code: 'invalid', error: err.message });
  log.warnOnce(`browser:${errMsg(err)}`, tr('Navegador: erro ({0}).', [errMsg(err)]));
  sendJson(res, 500, { ok: false, code: 'failed', error: errMsg(err).split('\n')[0].slice(0, 300) });
}

export function createBrowserRoutes(browser: BrowserService): (req: IncomingMessage, res: ServerResponse, url: URL) => void {
  const act = async (action: string, body: Rec, signal: AbortSignal): Promise<Rec> => {
    const sid = body.sessionId as string;
    switch (action) {
      case 'abrir':
        return { ok: true, ...(await browser.abrir(sid, body.url)) };
      case 'navegar':
        return { ok: true, ...(await browser.navegar(sid, body.tabId, body.url, body.acao)) };
      case 'ler':
        return { ok: true, ...(await browser.ler(sid, body.tabId, body.parte)) };
      case 'rolar':
        return { ok: true, ...(await browser.rolar(sid, body.tabId, body.direcao, body.ref, body.quanto)) };
      case 'tecla':
        return { ok: true, ...(await browser.tecla(sid, body.tabId, body.tecla, body.ref, body.elemento, signal)) };
      case 'selecionar':
        return { ok: true, ...(await browser.selecionar(sid, body.tabId, body.ref, body.valores, body.elemento, signal)) };
      case 'passar_mouse':
        return { ok: true, ...(await browser.passarMouse(sid, body.tabId, body.ref)) };
      case 'esperar':
        return { ok: true, ...(await browser.esperar(sid, body.tabId, body.texto, body.sumir, body.ms)) };
      case 'ver_tela':
        return { ok: true, ...(await browser.verTela(sid, body.tabId, body.ref)) };
      case 'pedir_ajuda':
        return { ok: true, ...(await browser.pedirAjuda(sid, body.tabId, body.motivo, signal)) };
      case 'enviar_arquivo':
        return { ok: true, ...(await browser.enviarArquivo(sid, body.tabId, body.ref, body.caminhos, body.elemento, signal)) };
      case 'clicar':
        return { ok: true, ...(await browser.clicar(sid, body.tabId, body.ref, body.elemento, signal)) };
      case 'clicar_ponto':
        return { ok: true, ...(await browser.clicarPonto(sid, body.tabId, body.x, body.y, body.elemento, signal)) };
      case 'digitar':
        return { ok: true, ...(await browser.digitar(sid, body.tabId, body.ref, body.texto, body.enviar, body.elemento, signal)) };
      case 'whatsapp_status':
        return { ok: true, ...(await browser.whatsappStatus(sid)) };
      case 'whatsapp_enviar':
        return { ok: true, ...(await browser.whatsappEnviar(sid, body.contato, body.texto, signal)) };
      case 'whatsapp_ler':
        return { ok: true, ...(await browser.whatsappLer(sid, body.contato, body.quantas)) };
      case 'abas':
        return { ok: true, abas: await browser.abas(sid) };
      default:
        return { ok: true, ...(await browser.fechar(sid, body.tabId)) };
    }
  };

  return (req, res, url) => {
    const action = url.pathname.slice('/api/browser/'.length);
    const method = req.method ?? 'GET';
    if (action === 'config') {
      if (method === 'GET' || method === 'HEAD') return sendJson(res, 200, { ok: true, ...browser.config.get() });
      if (method !== 'PUT') {
        res.setHeader('Allow', 'GET, PUT');
        return sendJson(res, 405, { ok: false, error: tr('método não permitido') });
      }
      readJson(req)
        .then(async (body) => {
          const before = browser.config.get().janela;
          const next = browser.config.update(body);
          if (next.janela !== before) await browser.reopen();
          return next;
        })
        .then((next) => sendJson(res, 200, { ok: true, ...next }))
        .catch((err) => {
          if (err instanceof InvalidBrowserConfig) sendJson(res, 400, { ok: false, code: 'invalid', error: err.message });
          else fail(res, err);
        });
      return;
    }
    if (action === 'tela') {
      if (method === 'GET' || method === 'HEAD') {
        Promise.all([browser.tela(), browser.quadroAbas()]).then(
          ([shot, abas]) => {
            if (res.destroyed) return;
            if (!shot) {
              res.writeHead(204, { 'Cache-Control': 'no-store', ...dialogHeaders(browser.pageDialog()), ...tabHeader(abas) });
              res.end();
              return;
            }
            const headers: Record<string, string | number> = {
              'Content-Type': 'image/jpeg',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Cross-Origin-Resource-Policy': 'same-origin',
              'X-Page-Url': encodeURIComponent(shot.url),
              'X-Page-Title': encodeURIComponent(shot.title),
              ...dialogHeaders(browser.pageDialog()),
              ...tabHeader(abas),
            };
            if (method === 'HEAD') {
              res.writeHead(200, headers);
              res.end();
              return;
            }
            res.writeHead(200, { ...headers, 'Content-Length': shot.jpeg.length });
            res.end(shot.jpeg);
          },
          (err) => fail(res, err),
        );
        return;
      }
      if (method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return sendJson(res, 405, { ok: false, error: tr('método não permitido') });
      }
      readJson(req)
        .then((raw) => {
          const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Rec) : {};
          return browser.telaAgir(body);
        })
        .then(
          () => {
            if (!res.destroyed && !res.writableEnded) sendJson(res, 200, { ok: true });
          },
          (err) => fail(res, err),
        );
      return;
    }
    if (action === 'screenshot') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return sendJson(res, 405, { ok: false, error: tr('método não permitido') });
      }
      const tabId = url.searchParams.get('tabId') ?? undefined;
      browser.screenshot(url.searchParams.get('sessionId') ?? '', tabId).then(
        (jpg) => {
          if (res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpg.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end(jpg);
        },
        (err) => fail(res, err),
      );
      return;
    }
    if (!ACTIONS.has(action)) return sendJson(res, 404, { ok: false, error: tr('rota desconhecida') });
    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendJson(res, 405, { ok: false, error: tr('método não permitido') });
    }
    // Espera de aprovação: sem tempo limite no socket; conexão fechada = desistiu (a trava solta o pedido).
    req.socket.setTimeout(0);
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    readJson(req)
      .then((raw) => {
        const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Rec) : {};
        return act(action, body, ac.signal);
      })
      .then(
        (out) => {
          if (!res.destroyed && !res.writableEnded) sendJson(res, 200, out);
        },
        (err) => fail(res, err),
      );
  };
}
