import { afterEach, describe, expect, it, vi } from 'vitest';
import { Comandos } from '../tcp/comandos.js';
import { ComandosBackend } from './comandosBackend.js';

const IMEI = '864032050668829';
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const json = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } });

// fetch falso: las consultas de pendientes devuelven, en orden, lo de `lotes` (después cuelgan hasta que se corte);
// los resultados responden 204 y se guardan
function backendFalso(lotes: unknown[][], resultado: () => Response = () => new Response(null, { status: 204 })) {
  const consultas: string[] = [];
  const resultados: { url: string; cuerpo: unknown }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const texto = String(url);
    if (texto.includes('/pendientes')) {
      consultas.push(texto);
      const lote = lotes.shift();
      if (lote) return json(lote);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('abortada'))));
    }
    resultados.push({ url: texto, cuerpo: JSON.parse(init?.body as string) });
    return resultado();
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, consultas, resultados };
}

const crear = (backend: ReturnType<typeof backendFalso>) => {
  let cliente: ComandosBackend | undefined;
  const comandos = new Comandos(
    () => new Date('2026-12-14T12:00:00.000Z'),
    (c) => cliente?.alCambiar(c),
  );
  cliente = new ComandosBackend({ backendUrl: 'http://backend', apiKey: 'clave', comandos, fetch: backend.fetch, log, esperaSegundos: 25, minimoEntreConsultasMs: 5 });
  return { comandos, cliente };
};

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('ComandosBackend', () => {
  it('la primera consulta pide reinicio; los comandos recibidos entran a la cola con su id del Backend', async () => {
    const backend = backendFalso([[{ idComando: 7, imei: IMEI, texto: 'STATUS#' }]]);
    const { comandos, cliente } = crear(backend);
    cliente.iniciar();
    await vi.waitFor(() => expect(backend.consultas).toHaveLength(2));

    expect(backend.consultas[0]).toBe('http://backend/adaptador/comandos/pendientes?esperar=25&reinicio=true');
    expect(backend.consultas[1]).toBe('http://backend/adaptador/comandos/pendientes?esperar=25');
    expect(comandos.lista(IMEI)).toMatchObject([{ texto: 'STATUS#', estado: 'en cola', idBackend: 7 }]);
    await cliente.detener();
  });

  it('informa al Backend cuando el comando sale y cuando el equipo responde', async () => {
    const backend = backendFalso([[{ idComando: 7, imei: IMEI, texto: 'STATUS#' }]]);
    const { comandos, cliente } = crear(backend);
    cliente.iniciar();
    await vi.waitFor(() => expect(comandos.lista(IMEI)).toHaveLength(1));

    const enviar = vi.fn();
    comandos.actividad(IMEI, enviar);
    const [, bandera] = enviar.mock.calls[0] as [string, number];
    comandos.respuesta(IMEI, bandera, 'Battery:80%');

    await vi.waitFor(() => expect(backend.resultados).toHaveLength(2));
    expect(backend.resultados).toEqual([
      { url: 'http://backend/adaptador/comandos/7/resultado', cuerpo: { estado: 'ENVIADO', respuesta: null, fecha: '2026-12-14T12:00:00.000Z' } },
      {
        url: 'http://backend/adaptador/comandos/7/resultado',
        cuerpo: { estado: 'RESPONDIDO', respuesta: 'Battery:80%', fecha: '2026-12-14T12:00:00.000Z' },
      },
    ]);
    await cliente.detener();
  });

  it('rechaza (y lo informa) un comando que no está en la lista del adaptador', async () => {
    const backend = backendFalso([[{ idComando: 9, imei: IMEI, texto: 'SERVER,1,1.2.3.4,5023,0#' }]]);
    const { comandos, cliente } = crear(backend);
    cliente.iniciar();
    await vi.waitFor(() => expect(backend.resultados).toHaveLength(1));

    expect(backend.resultados[0].cuerpo).toMatchObject({ estado: 'RECHAZADO' });
    expect(comandos.lista()).toHaveLength(0);
    await cliente.detener();
  });

  it('no duplica un comando que el Backend vuelve a entregar', async () => {
    const backend = backendFalso([
      [{ idComando: 7, imei: IMEI, texto: 'STATUS#' }],
      [{ idComando: 7, imei: IMEI, texto: 'STATUS#' }],
    ]);
    const { comandos, cliente } = crear(backend);
    cliente.iniciar();
    await vi.waitFor(() => expect(backend.consultas).toHaveLength(3));
    expect(comandos.lista()).toHaveLength(1);
    await cliente.detener();
  });

  it('si el Backend falla, espera y vuelve a consultar', async () => {
    vi.useFakeTimers();
    let llamadas = 0;
    const fetch = vi.fn(async () => {
      llamadas += 1;
      if (llamadas === 1) throw new Error('ECONNREFUSED');
      return json([]);
    });
    const comandos = new Comandos();
    const cliente = new ComandosBackend({ backendUrl: 'http://backend', apiKey: 'clave', comandos, fetch, log, esperaSegundos: 25 });
    cliente.iniciar();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(cliente.estado()).toMatchObject({ conectado: false });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(cliente.estado()).toMatchObject({ conectado: true });
    await cliente.detener();
  });

  it('reintenta un resultado si el Backend no responde, y descarta uno que rechaza con 4xx', async () => {
    vi.useFakeTimers();
    const respuestas = [new Response(null, { status: 503 }), new Response(null, { status: 204 }), new Response(null, { status: 404 })];
    const backend = backendFalso([], () => respuestas.shift() ?? new Response(null, { status: 204 }));
    const { cliente } = crear(backend);

    cliente.alCambiar({ ...base(), idBackend: 7, estado: 'enviado', enviado: '2026-12-14T12:00:00.000Z' });
    await vi.waitFor(() => expect(backend.resultados).toHaveLength(1));
    expect(cliente.estado().resultadosPorInformar).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(backend.resultados).toHaveLength(2);
    expect(cliente.estado().resultadosPorInformar).toBe(0);

    cliente.alCambiar({ ...base(), idBackend: 8, estado: 'enviado', enviado: '2026-12-14T12:00:00.000Z' });
    await vi.waitFor(() => expect(backend.resultados).toHaveLength(3));
    await vi.waitFor(() => expect(cliente.estado().resultadosPorInformar).toBe(0));
    expect(log.error).toHaveBeenCalled();
  });

  it('ignora los comandos que no vinieron del Backend (scripts/comando-gps.sh)', () => {
    const backend = backendFalso([]);
    const { cliente } = crear(backend);
    cliente.alCambiar({ ...base(), idBackend: null, estado: 'enviado' });
    expect(cliente.estado().resultadosPorInformar).toBe(0);
    expect(backend.fetch).not.toHaveBeenCalled();
  });
});

const base = () => ({
  id: 1,
  imei: IMEI,
  texto: 'STATUS#',
  estado: 'en cola' as const,
  creado: '2026-12-14T12:00:00.000Z',
  enviado: null,
  respondido: null,
  respuesta: null,
  idBackend: null,
});
