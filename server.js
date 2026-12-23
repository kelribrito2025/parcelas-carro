// Controle das parcelas do carro. "/" é público (só leitura); "/admin" pede senha e permite marcar pagamentos.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const aqui = import.meta.dirname;
const SENHA = process.env.SENHA_ADMIN || '';
const noRailway = !!(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT);
const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const PASTA = process.env.PASTA_DADOS || volume || path.join(aqui, 'dados');
// Sem volume no Railway, os dados sumiriam a cada publicação: melhor recusar do que perder pagamento marcado.
const semVolume = noRailway && !volume;
fs.mkdirSync(PASTA, { recursive: true });
const ARQ = path.join(PASTA, 'parcelas.json');
const ARQ_CHAVE = path.join(PASTA, 'chave');

const gravar = (arq, txt) => { fs.writeFileSync(arq + '.tmp', txt, { mode: 0o600 }); fs.renameSync(arq + '.tmp', arq); };
if (!fs.existsSync(ARQ_CHAVE)) gravar(ARQ_CHAVE, crypto.randomBytes(32).toString('hex'));
const CHAVE = fs.readFileSync(ARQ_CHAVE, 'utf8') + SENHA;

const FIXO = { entrada: 10000, parcela: 2500, n: 18 };
const VAZIO = { rev: 0, estado: { carro: '', nome: '', inicio: '', pagos: {} } };
const ler = () => (fs.existsSync(ARQ) ? JSON.parse(fs.readFileSync(ARQ, 'utf8')) : VAZIO);

const pagina = fs.readFileSync(path.join(aqui, 'pagina.html'), 'utf8');
const entrar = fs.readFileSync(path.join(aqui, 'entrar.html'), 'utf8');

const hmac = (t) => crypto.createHmac('sha256', CHAVE).update(t).digest('hex');
const igual = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
const DIAS = 30;
function logado(req) {
  const [exp, ass] = (/(?:^|; )sessao=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '').split('.');
  return !!SENHA && !!ass && Number(exp) > Date.now() && igual(ass, hmac(exp));
}

const dataOk = (d) => typeof d === 'string' && /^20\d\d-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
function validar(e) {
  if (!e || typeof e !== 'object' || !e.pagos || typeof e.pagos !== 'object') return null;
  if (typeof e.carro !== 'string' || typeof e.nome !== 'string' || e.carro.length > 50 || e.nome.length > 50) return null;
  if (e.inicio !== '' && !dataOk(e.inicio)) return null;
  const pagos = {};
  for (const [k, d] of Object.entries(e.pagos)) {
    if (!(k === 'e' || (/^[1-9]\d?$/.test(k) && Number(k) <= FIXO.n)) || !dataOk(d)) return null;
    pagos[k] = d;
  }
  return { carro: e.carro, nome: e.nome, inicio: e.inicio, pagos };
}

// Trava de tentativas de senha: 8 erros por endereço a cada 15 minutos.
const erros = new Map();
const JANELA = 15 * 60e3;
setInterval(() => { for (const [ip, e] of erros) if (e.ate < Date.now()) erros.delete(ip); }, JANELA).unref();

async function corpo(req) {
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw new Error('tipo');
  let t = '';
  for await (const c of req) { t += c; if (t.length > 20000) throw new Error('grande'); }
  return JSON.parse(t) || {};
}

const servidor = http.createServer(async (req, res) => {
  const resp = (cod, tipo, txt, extra = {}) => res.writeHead(cod, {
    'Content-Type': tipo + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...extra }).end(txt);
  const json = (cod, o, extra) => resp(cod, 'application/json', JSON.stringify(o), extra);
  const mostrar = (dono) => {
    const { rev, estado } = ler();
    const dados = JSON.stringify({ rev, dono, estado: { ...FIXO, ...estado } }).replace(/</g, '\\u003c');
    resp(200, 'text/html', pagina.replace('__DADOS__', () => dados));
  };
  try {
    const rota = req.method + ' ' + req.url.split('?')[0];
    if (rota === 'GET /') return mostrar(false);
    if (rota === 'GET /saude') return json(200, { ok: true });
    if (rota === 'GET /admin') return logado(req) ? mostrar(true) : resp(200, 'text/html', entrar);
    if (rota === 'POST /api/entrar') {
      if (SENHA.length < 8) return json(503, { erro: 'Falta definir a senha (SENHA_ADMIN, com 8 letras ou mais) no Railway.' });
      const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
      let e = erros.get(ip);
      if (!e || e.ate < Date.now()) e = { n: 0, ate: Date.now() + JANELA };
      if (e.n >= 8) return json(429, { erro: 'Muitas tentativas. Espere 15 minutos.' });
      const { senha } = await corpo(req);
      if (typeof senha !== 'string' || !igual(senha, SENHA)) { e.n++; erros.set(ip, e); return json(401, { erro: 'Senha errada.' }); }
      erros.delete(ip);
      const exp = String(Date.now() + DIAS * 864e5);
      return json(200, { ok: true }, { 'Set-Cookie': `sessao=${exp}.${hmac(exp)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DIAS * 86400}${noRailway ? '; Secure' : ''}` });
    }
    if (rota === 'POST /api/salvar') {
      if (!logado(req)) return json(401, { erro: 'Entre de novo.' });
      if (semVolume) return json(503, { erro: 'Não salvou: falta criar o volume no Railway, onde os dados ficam guardados.' });
      const c = await corpo(req), estado = validar(c.estado), { rev } = ler();
      if (!estado) return json(400, { erro: 'Não salvou: confira as datas preenchidas.' });
      if (c.rev !== rev) return json(409, { erro: 'Página desatualizada.' });
      gravar(ARQ, JSON.stringify({ rev: rev + 1, estado }));
      return json(200, { ok: true });
    }
    resp(404, 'text/plain', 'Página não encontrada');
  } catch (e) {
    if (e instanceof SyntaxError || ['tipo', 'grande'].includes(e.message)) return json(400, { erro: 'Pedido inválido.' });
    console.error(e);
    if (!res.headersSent) json(500, { erro: 'Erro no servidor. Tente de novo.' });
  }
});
servidor.listen(process.env.PORT || 3000, () => console.log('No ar. Dados em', PASTA));
