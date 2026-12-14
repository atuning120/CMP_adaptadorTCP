import { validarComando } from '../gt06/comandosPermitidos.js';
import type { Comando, Comandos } from '../tcp/comandos.js';

/*
 * Comandos que el ADMIN manda desde el panel web. El Backend los guarda y el adaptador los pide con long-polling
 * (GET /adaptador/comandos/pendientes?esperar=25): la consulta queda abierta hasta que haya uno o pasen 25 s, así un
 * comando sale al tiro sin consultar cada pocos segundos y sin abrir puertos en la VM (el HTTP del adaptador solo
 * escucha en 127.0.0.1). Cada comando entra a la misma cola que los de scripts/comando-gps.sh, y lo que pasa con él
 * (enviado, respondido, o rechazado si no está en la lista de permitidos) se le informa al Backend
 * (POST /adaptador/comandos/:id/resultado), reintentando si no responde.
 */

export interface OpcionesComandosBackend {
  backendUrl: string;
  apiKey: string;
  comandos: Comandos;
  // Inyectables para los tests
  fetch?: typeof fetch;
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
  esperaSegundos?: number;
  minimoEntreConsultasMs?: number;
  ahora?: () => Date;
}

type EstadoResultado = 'ENVIADO' | 'RESPONDIDO' | 'RECHAZADO';
interface Resultado {
  idComando: number;
  estado: EstadoResultado;
  respuesta: string | null;
  fecha: string; // ISO
}

// Para /health
export interface EstadoComandosBackend {
  // La última consulta al Backend respondió bien
  conectado: boolean;
  ultimaConsultaOk: string | null;
  ultimoError: { fecha: string; detalle: string } | null;
  resultadosPorInformar: number;
}

const ESPERA_POR_DEFECTO_S = 25;
// Más que la espera del Backend, para no cortar una consulta que todavía puede traer comandos
const MARGEN_TIMEOUT_MS = 15_000;
// Piso entre consultas: si el Backend contesta al tiro (no retiene la consulta), no se le pregunta en un bucle
const MINIMO_ENTRE_CONSULTAS_MS = 1_000;
const REINTENTO_INICIAL_MS = 2_000;
const REINTENTO_MAXIMO_MS = 60_000;
// Un Backend sin estos endpoints (404, todavía no desplegado) se vuelve a probar cada tanto
const ESPERA_SIN_ENDPOINT_MS = 5 * 60_000;
const TIMEOUT_RESULTADO_MS = 15_000;
const MAXIMO_RESULTADOS = 500;
const LARGO_MAXIMO_DETALLE = 300;

interface ComandoRecibido {
  idComando: number;
  imei: string;
  texto: string;
}

const esComandoRecibido = (valor: unknown): valor is ComandoRecibido => {
  const c = valor as Partial<ComandoRecibido> | null;
  return typeof c?.idComando === 'number' && typeof c.imei === 'string' && typeof c.texto === 'string';
};

export class ComandosBackend {
  private readonly fetch: typeof fetch;
  private readonly log: Pick<Console, 'info' | 'warn' | 'error'>;
  private readonly esperaSegundos: number;
  private readonly minimoEntreConsultasMs: number;
  private readonly ahora: () => Date;
  private readonly corte = new AbortController();
  private detenido = false;
  private ciclo: Promise<void> | null = null;
  private reintento = REINTENTO_INICIAL_MS;
  private readonly resultados: Resultado[] = [];
  private informando: Promise<void> | null = null;
  private temporizadorResultados: NodeJS.Timeout | null = null;
  private esperaResultados = REINTENTO_INICIAL_MS;
  private conectado = false;
  private ultimaConsultaOk: Date | null = null;
  private ultimoError: { fecha: Date; detalle: string } | null = null;

  constructor(private readonly opciones: OpcionesComandosBackend) {
    this.fetch = opciones.fetch ?? fetch;
    this.log = opciones.log ?? console;
    this.esperaSegundos = opciones.esperaSegundos ?? ESPERA_POR_DEFECTO_S;
    this.minimoEntreConsultasMs = opciones.minimoEntreConsultasMs ?? MINIMO_ENTRE_CONSULTAS_MS;
    this.ahora = opciones.ahora ?? (() => new Date());
  }

  estado(): EstadoComandosBackend {
    return {
      conectado: this.conectado,
      ultimaConsultaOk: this.ultimaConsultaOk?.toISOString() ?? null,
      ultimoError: this.ultimoError ? { fecha: this.ultimoError.fecha.toISOString(), detalle: this.ultimoError.detalle } : null,
      resultadosPorInformar: this.resultados.length,
    };
  }

  iniciar() {
    this.ciclo ??= this.consultarSiempre();
  }

  // Corta la consulta abierta y deja de pedir. Los resultados sin informar se pierden (viven en memoria)
  async detener() {
    this.detenido = true;
    this.corte.abort();
    if (this.temporizadorResultados) clearTimeout(this.temporizadorResultados);
    await this.ciclo;
  }

  // Comandos.alCambiar: solo interesan los que vinieron del Backend
  alCambiar(comando: Comando) {
    if (comando.idBackend === null) return;
    if (comando.estado === 'enviado') this.informar(comando.idBackend, 'ENVIADO', null, comando.enviado);
    if (comando.estado === 'respondido') this.informar(comando.idBackend, 'RESPONDIDO', comando.respuesta, comando.respondido);
  }

  private async consultarSiempre() {
    // La primera consulta pide también los que el Backend ya nos había entregado: un reinicio perdió la cola en memoria
    let reinicio = true;
    while (!this.detenido) {
      const inicio = Date.now();
      let espera = await this.consultar(reinicio);
      if (espera === 0) {
        reinicio = false;
        espera = this.minimoEntreConsultasMs - (Date.now() - inicio);
      }
      if (espera > 0 && !this.detenido) await this.dormir(espera);
    }
  }

  // Devuelve cuánto esperar antes de la próxima consulta (0 = al tiro)
  private async consultar(reinicio: boolean): Promise<number> {
    const url = `${this.opciones.backendUrl}/adaptador/comandos/pendientes?esperar=${this.esperaSegundos}${reinicio ? '&reinicio=true' : ''}`;
    let respuesta: Response;
    try {
      respuesta = await this.fetch(url, {
        headers: { 'X-Api-Key': this.opciones.apiKey },
        signal: AbortSignal.any([this.corte.signal, AbortSignal.timeout(this.esperaSegundos * 1000 + MARGEN_TIMEOUT_MS)]),
      });
    } catch (error) {
      if (this.detenido) return 0;
      return this.fallo(`Sin conexión con el Backend (comandos): ${(error as Error).message}`);
    }
    if (respuesta.status === 404) {
      this.conectado = false;
      this.registrarError('El Backend no tiene /adaptador/comandos (¿versión anterior?)');
      return ESPERA_SIN_ENDPOINT_MS;
    }
    if (!respuesta.ok) return this.fallo(`El Backend respondió ${respuesta.status} al pedir comandos`);

    let lista: unknown;
    try {
      lista = await respuesta.json();
    } catch (error) {
      return this.fallo(`Respuesta de comandos inválida: ${(error as Error).message}`);
    }
    this.conectado = true;
    this.ultimaConsultaOk = this.ahora();
    this.reintento = REINTENTO_INICIAL_MS;
    for (const recibido of Array.isArray(lista) ? lista : []) {
      if (esComandoRecibido(recibido)) this.recibir(recibido);
    }
    return 0;
  }

  private recibir({ idComando, imei, texto }: ComandoRecibido) {
    // El Backend ya validó, pero aquí manda la lista del adaptador (la que está desplegada junto al protocolo)
    const validado = validarComando(texto);
    if (!/^\d{15}$/.test(imei)) return this.informar(idComando, 'RECHAZADO', 'IMEI inválido', null);
    if (!validado.ok) return this.informar(idComando, 'RECHAZADO', validado.error, null);
    this.log.info(`Comando ${idComando} del panel para ${imei}: ${validado.texto}`);
    this.opciones.comandos.encolar(imei, validado.texto, idComando);
  }

  private fallo(detalle: string): number {
    this.conectado = false;
    this.registrarError(detalle);
    this.log.warn(`${detalle}; reintento en ${this.reintento / 1000} s`);
    const espera = this.reintento;
    this.reintento = Math.min(this.reintento * 2, REINTENTO_MAXIMO_MS);
    return espera;
  }

  private registrarError(detalle: string) {
    this.ultimoError = { fecha: this.ahora(), detalle: detalle.slice(0, LARGO_MAXIMO_DETALLE) };
  }

  private dormir(ms: number) {
    return new Promise<void>((resolve) => {
      const alCortar = () => {
        clearTimeout(temporizador);
        resolve();
      };
      const temporizador = setTimeout(() => {
        this.corte.signal.removeEventListener('abort', alCortar);
        resolve();
      }, ms);
      this.corte.signal.addEventListener('abort', alCortar, { once: true });
    });
  }

  // ── Resultados hacia el Backend, en orden y con reintento ──────────────────────────────────────────

  private informar(idComando: number, estado: EstadoResultado, respuesta: string | null, fecha: string | null) {
    this.resultados.push({ idComando, estado, respuesta, fecha: fecha ?? this.ahora().toISOString() });
    if (this.resultados.length > MAXIMO_RESULTADOS) this.resultados.shift();
    if (!this.temporizadorResultados) void this.enviarResultados();
  }

  // Envía los pendientes de a uno; resuelve cuando no quedan o el Backend falla (entonces programa un reintento)
  enviarResultados(): Promise<void> {
    this.informando ??= this.vaciarResultados().finally(() => {
      this.informando = null;
    });
    return this.informando;
  }

  private async vaciarResultados() {
    while (this.resultados.length > 0 && !this.detenido) {
      const resultado = this.resultados[0];
      const envio = await this.enviarResultado(resultado);
      if (envio === 'reintentar') {
        this.temporizadorResultados = setTimeout(() => {
          this.temporizadorResultados = null;
          void this.enviarResultados();
        }, this.esperaResultados);
        this.esperaResultados = Math.min(this.esperaResultados * 2, REINTENTO_MAXIMO_MS);
        return;
      }
      this.resultados.shift();
      this.esperaResultados = REINTENTO_INICIAL_MS;
    }
  }

  private async enviarResultado({ idComando, ...cuerpo }: Resultado): Promise<'ok' | 'descartar' | 'reintentar'> {
    let respuesta: Response;
    try {
      respuesta = await this.fetch(`${this.opciones.backendUrl}/adaptador/comandos/${idComando}/resultado`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.opciones.apiKey },
        body: JSON.stringify(cuerpo),
        signal: AbortSignal.timeout(TIMEOUT_RESULTADO_MS),
      });
    } catch (error) {
      this.registrarError(`No se pudo informar el comando ${idComando}: ${(error as Error).message}`);
      return 'reintentar';
    }
    if (respuesta.ok) return 'ok';
    if (respuesta.status >= 500 || respuesta.status === 408 || respuesta.status === 429) return 'reintentar';
    // 4xx (p. ej. el comando ya no existe): reintentar no lo arregla
    this.log.error(`El Backend rechazó el resultado del comando ${idComando} (${respuesta.status})`);
    return 'descartar';
  }
}
