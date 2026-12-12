/**
 * Couche WebGL2 des attaques en cours, partagée par la carte 3D et le banc de
 * mesure. Un seul draw call par image : la géométrie est téléversée quand le
 * flux change, l'animation est calculée dans le shader à partir de l'horloge.
 *
 * Aucune dépendance d'exécution : ce module est transpilé tel quel dans le
 * navigateur de mesure de cadence.
 */

export type LiveAttack = {
  id: string;
  family: string;
  assertionType: string;
  severity: number;
  observedAt: string;
  lat: number;
  lon: number;
  orgId: number | null;
  sourceId: string;
  dept: string | null;
};

/** Miroir des jetons --family-* du thème Stone. Valeurs statiques : ce module
 * reste transpilable seul dans le navigateur de mesure de cadence. */
export const LIVE_FAMILY_COLORS: Record<string, [number, number, number]> = {
  ransomware: [0.9176, 0.3333, 0.2824],
  vuln: [0.9098, 0.5137, 0.2275],
  phishing: [0.8784, 0.702, 0.2549],
  malware: [0.7882, 0.3922, 0.6902],
  cert: [0.2902, 0.5647, 0.851],
  cert_fr: [0.4039, 0.9098, 0.9765],
  cti: [0.4196, 0.5608, 0.7098],
  typosquat: [0.2392, 0.8588, 0.851],
  reputation: [0.3725, 0.749, 0.5294],
  presse_locale: [0.4902, 0.5569, 0.6392],
  // Familles historiques sans jeton dédié : teintes distinctes du repli neutre.
  leaks: [0.99, 0.66, 0.2],
  paste: [0.95, 0.5, 0.7],
};
const FALLBACK_COLOR: [number, number, number] = [0.502, 0.5333, 0.5882];

/** Projection Web Mercator, identique à celle de MapLibre (monde = 1). */
export function mercator(lon: number, lat: number): [number, number] {
  const x = (lon + 180) / 360;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  return [x, y];
}

/** Taille (px) de base : la sévérité 1..5 reste lisible même à 1000 points. */
const MIN_POINT_SIZE = 12;
const MAX_POINT_SIZE = 30;
export const LIVE_FADE_WINDOW_SEC = 90;
export const LIVE_FADE_FLOOR = 0.25;

/** Secondes depuis minuit UTC ; -1 pour un temps absent ou invalide. */
export function liveClockSeconds(nowMs: number): number {
  if (!Number.isFinite(nowMs)) return -1;
  const withinDay = ((nowMs % 86_400_000) + 86_400_000) % 86_400_000;
  return withinDay / 1000;
}

/** Date ISO du flux → seconde UTC du jour, sans objet Date alloué. */
export function attackObservedSeconds(observedAt: string): number {
  const ms = Date.parse(observedAt);
  return Number.isFinite(ms) ? liveClockSeconds(ms) : -1;
}

/** Taille et intensité bornées, dérivées de la sévérité. */
export function liveAttackSeverity(severity: number): { size: number; intensity: number } {
  const finite = Number.isFinite(severity) ? severity : 1;
  const s = Math.min(1, Math.max(0, finite - 1) / 4);
  return {
    size: MIN_POINT_SIZE + s * (MAX_POINT_SIZE - MIN_POINT_SIZE),
    intensity: 0.55 + s * 0.4,
  };
}

/** Couleur de famille (jetons du thème), avec repli neutre. */
export function liveAttackColor(family: string): [number, number, number] {
  return LIVE_FAMILY_COLORS[family] ?? FALLBACK_COLOR;
}

/** Fondu borné : les anciennes attaques s'estompent sans disparaître. */
export function liveAttackFade(ageSeconds: number): number {
  if (!Number.isFinite(ageSeconds)) return LIVE_FADE_FLOOR;
  const t = Math.min(1, Math.max(0, ageSeconds / LIVE_FADE_WINDOW_SEC));
  return 1 - (1 - LIVE_FADE_FLOOR) * t;
}

/** Attributs visuels d'une attaque : couleur, taille, intensité, date GPU. */
export function liveAttackVisual(attack: LiveAttack): {
  color: [number, number, number];
  size: number;
  intensity: number;
  observedSeconds: number;
} {
  const { size, intensity } = liveAttackSeverity(attack.severity);
  return {
    color: liveAttackColor(attack.family),
    size,
    intensity,
    observedSeconds: attackObservedSeconds(attack.observedAt),
  };
}

/** 8 floats par attaque : x, y, hauteur, r, g, b, taille, seconde UTC.
 * Écrit dans `target` si sa capacité suffit (vue exacte renvoyée), sinon
 * alloue un tableau de la taille requise : aucun alloc si réutilisé. */
export function packAttacksInto(attacks: readonly LiveAttack[], target: Float32Array): Float32Array {
  const needed = attacks.length * 8;
  const out = target.length >= needed ? target : new Float32Array(needed);
  for (let i = 0; i < attacks.length; i++) {
    const a = attacks[i]!;
    const [x, y] = mercator(a.lon, a.lat);
    const visual = liveAttackVisual(a);
    const o = i * 8;
    const finite = Number.isFinite(a.severity) ? a.severity : 1;
    out[o] = x;
    out[o + 1] = y;
    out[o + 2] = 0.00008 * Math.min(5, Math.max(1, finite));
    out[o + 3] = visual.color[0] * visual.intensity;
    out[o + 4] = visual.color[1] * visual.intensity;
    out[o + 5] = visual.color[2] * visual.intensity;
    out[o + 6] = visual.size;
    out[o + 7] = visual.observedSeconds;
  }
  return out.length === needed ? out : out.subarray(0, needed);
}

export function packAttacks(attacks: readonly LiveAttack[]): Float32Array {
  return packAttacksInto(attacks, new Float32Array(attacks.length * 8));
}

// Brouillon de hachage réutilisé : la signature se calcule sans allocation.
const hashView = new DataView(new ArrayBuffer(4));
function hashFloat(h: number, v: number): number {
  hashView.setFloat32(0, v);
  return Math.imul(h ^ hashView.getUint32(0), 2654435761);
}
function hashString(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 2654435761);
  return h;
}

/** Signature des champs qui entrent dans le pack (id, famille, sévérité,
 * lon/lat, observedAt) : inchangée ⇒ géométrie GPU identique, re-upload inutile.
 * Relue sur les valeurs courantes : une mutation en place est détectée. */
export function attackSignature(attacks: readonly LiveAttack[]): number {
  let h = Math.imul(attacks.length + 1, 2654435761);
  for (let i = 0; i < attacks.length; i++) {
    const a = attacks[i]!;
    h = hashString(h, a.id);
    h = hashString(h, a.family);
    h = hashString(h, a.observedAt);
    h = hashFloat(h, a.severity);
    h = hashFloat(h, a.lon);
    h = hashFloat(h, a.lat);
  }
  return h | 0;
}

export type AttackPackCache = {
  update: (attacks: readonly LiveAttack[]) => { data: Float32Array; changed: boolean };
};

/** Pack + mémo : ne re-packe (ni n'alloue) que si la signature a changé.
 * Le tampon sous-jacent ne fait que grandir ; `data` est une vue exacte. */
export function createAttackPackCache(
  pack: (attacks: readonly LiveAttack[], target: Float32Array) => Float32Array = packAttacksInto,
): AttackPackCache {
  let buffer: Float32Array = new Float32Array(0);
  let data: Float32Array = buffer;
  let signature: number | null = null;
  return {
    update(attacks) {
      const next = attackSignature(attacks);
      if (next === signature) return { data, changed: false };
      const needed = attacks.length * 8;
      if (buffer.length < needed) buffer = new Float32Array(needed);
      data = pack(attacks, buffer);
      signature = next;
      return { data, changed: true };
    },
  };
}

/** Décision de frame pure : rien à dessiner si l'onglet est caché ou vide. */
export function shouldDrawLiveFrame(hidden: boolean, attackCount: number): boolean {
  return !hidden && attackCount > 0;
}

/** Temps du shader : figé à 0 en reduced-motion (animation non essentielle). */
export function liveFrameTimeMs(nowMs: number, reducedMotion: boolean): number {
  return reducedMotion ? 0 : nowMs;
}

/** Lecture d'environnement défensive (SSR / environnements sans DOM). */
export function documentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

let reduceMotionQuery: MediaQueryList | null | undefined;
/** Préférence système, lue une fois (la MediaQueryList se met à jour seule). */
export function prefersReducedMotion(): boolean {
  if (typeof matchMedia === "undefined") return false;
  if (reduceMotionQuery === undefined) reduceMotionQuery = matchMedia("(prefers-reduced-motion: reduce)");
  return reduceMotionQuery?.matches ?? false;
}

const FADE_SPAN = (1 - LIVE_FADE_FLOOR).toFixed(2);
const FADE_WINDOW = LIVE_FADE_WINDOW_SEC.toFixed(1);

const VERTEX_SHADER = `#version 300 es
in vec3 a_pos;
in vec3 a_color;
in vec2 a_meta;
uniform mat4 u_matrix;
uniform float u_time;
uniform float u_clock;
out vec4 v_color;
void main() {
  float phase = fract(sin(dot(a_pos.xy, vec2(12.9898, 78.233))) * 43758.5453) * 6.2831853;
  float wave = sin(u_time * 1.6 + phase);
  float age = mod(u_clock - a_meta.y + 43200.0, 86400.0) - 43200.0;
  float fade = a_meta.y < 0.0 ? 1.0 : 1.0 - ${FADE_SPAN} * clamp(age / ${FADE_WINDOW}, 0.0, 1.0);
  vec3 pos = vec3(a_pos.x, a_pos.y + a_pos.z * (0.5 + 0.5 * wave), a_pos.z);
  gl_Position = u_matrix * vec4(pos, 1.0);
  gl_PointSize = a_meta.x * (1.0 + 0.08 * wave);
  v_color = vec4(a_color, fade);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec4 v_color;
out vec4 outColor;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float d = dot(p, p);
  if (d > 1.0) discard;
  float core = 1.0 - smoothstep(0.02, 0.20, d);
  float halo = (1.0 - smoothstep(0.18, 1.0, d)) * 0.22;
  float a = min(0.92, (core * 0.95 + halo) * v_color.a);
  outColor = vec4(v_color.rgb, a);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("cannot create WebGL shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL shader failed: ${log}`);
  }
  return shader;
}

/** Rendu d'un lot d'attaques : une mise à jour de buffer, un draw call par image. */
export class LiveAttackRenderer {
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly buffer: WebGLBuffer;
  private readonly uMatrix: WebGLUniformLocation | null;
  private readonly uTime: WebGLUniformLocation | null;
  private readonly uClock: WebGLUniformLocation | null;
  private readonly attribPos: number;
  private readonly attribColor: number;
  private readonly attribMeta: number;
  private readonly packCache = createAttackPackCache();
  private count = 0;
  frames = 0;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!program) throw new Error("cannot create WebGL program");
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`WebGL program failed: ${log}`);
    }
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error("cannot create WebGL buffer");
    this.program = program;
    this.buffer = buffer;
    this.uMatrix = gl.getUniformLocation(program, "u_matrix");
    this.uTime = gl.getUniformLocation(program, "u_time");
    this.uClock = gl.getUniformLocation(program, "u_clock");
    this.attribPos = gl.getAttribLocation(program, "a_pos");
    this.attribColor = gl.getAttribLocation(program, "a_color");
    this.attribMeta = gl.getAttribLocation(program, "a_meta");
  }

  /** Re-packe et re-téléverse uniquement si la liste a réellement changé. */
  setAttacks(attacks: readonly LiveAttack[]): void {
    this.count = attacks.length;
    const { data, changed } = this.packCache.update(attacks);
    if (!changed) return;
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.buffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, data, this.gl.STATIC_DRAW);
  }

  get attackCount(): number {
    return this.count;
  }

  draw(matrix: ArrayLike<number>, timeMs: number, clockMs: number = timeMs): void {
    const gl = this.gl;
    if (gl.isContextLost() || this.count === 0) return;
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    const stride = 8 * 4;
    gl.enableVertexAttribArray(this.attribPos);
    gl.vertexAttribPointer(this.attribPos, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(this.attribColor);
    gl.vertexAttribPointer(this.attribColor, 3, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(this.attribMeta);
    gl.vertexAttribPointer(this.attribMeta, 2, gl.FLOAT, false, stride, 6 * 4);
    gl.uniformMatrix4fv(this.uMatrix, false, matrix as Float32List);
    gl.uniform1f(this.uTime, timeMs / 1000);
    gl.uniform1f(this.uClock, liveClockSeconds(clockMs));
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.POINTS, 0, this.count);
    this.frames++;
  }

  dispose(): void {
    this.gl.deleteBuffer(this.buffer);
    this.gl.deleteProgram(this.program);
  }
}

type RenderInput = { defaultProjectionData: { mainMatrix: number[] | Float32Array } };

/** Couche MapLibre : le matrix de projection de la carte pilote le shader. */
export class LiveAttackLayer {
  id = "live-attacks";
  type = "custom" as const;
  renderingMode = "3d" as const;
  frames = 0;
  private renderer: LiveAttackRenderer | null = null;
  private pending: LiveAttack[] = [];
  private map: unknown = null;

  onAdd(_map: unknown, gl: WebGL2RenderingContext): void {
    // Ré-ajout de la couche : libérer l'ancien renderer (programme GL et buffers)
    // avant d'en créer un nouveau.
    this.renderer?.dispose();
    this.renderer = new LiveAttackRenderer(gl);
    this.renderer.setAttacks(this.pending);
  }

  render(gl: WebGL2RenderingContext, options: RenderInput): void {
    if (!this.renderer) return;
    if (!shouldDrawLiveFrame(documentHidden(), this.renderer.attackCount)) return;
    this.renderer.draw(
      options.defaultProjectionData.mainMatrix,
      liveFrameTimeMs(performance.now(), prefersReducedMotion()),
      Date.now(),
    );
    this.frames = this.renderer.frames;
    void gl;
  }

  onRemove(): void {
    this.renderer?.dispose();
    this.renderer = null;
  }

  setAttacks(attacks: LiveAttack[]): void {
    this.pending = attacks;
    this.renderer?.setAttacks(attacks);
  }
}

/** File de données : instantané puis ajouts SSE, sans doublon ni texte libre.
 * À observedAt égal, le côté reçu en dernier (second argument) gagne. */
export function mergeAttacks(previous: readonly LiveAttack[], incoming: readonly LiveAttack[]): LiveAttack[] {
  const byId = new Map<string, LiveAttack>();
  for (const a of [...previous, ...incoming]) {
    if (!a || typeof a.id !== "string") continue;
    const current = byId.get(a.id);
    if (!current || String(a.observedAt) >= String(current.observedAt)) byId.set(a.id, a);
  }
  return [...byId.values()]
    .sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt)))
    .slice(0, 500);
}

/** Fusion d'un snapshot HTTP avec les attaques SSE déjà reçues.
 * Le snapshot fait foi pour tout ce qu'il couvre : une attaque live absente du
 * snapshot ne survit que si elle a été observée après son cutoff (max
 * observedAt du snapshot), sinon elle a été filtrée ou pas encore persistée
 * côté serveur et ne doit pas survivre toute la session. À observedAt égal,
 * le snapshot — reçu après les événements SSE — gagne (second argument). */
export function mergeSnapshotAttacks(liveAttacks: readonly LiveAttack[], snapshot: readonly LiveAttack[]): LiveAttack[] {
  const snapshotIds = new Set<string>();
  let cutoff = "";
  for (const a of snapshot) {
    if (!a || typeof a.id !== "string") continue;
    snapshotIds.add(a.id);
    if (String(a.observedAt) > cutoff) cutoff = String(a.observedAt);
  }
  const survivors = liveAttacks.filter(
    (a) => a && typeof a.id === "string" && (snapshotIds.has(a.id) || cutoff === "" || String(a.observedAt) > cutoff),
  );
  return mergeAttacks(survivors, snapshot);
}

export function normalizeAttack(raw: Record<string, unknown>): LiveAttack | null {
  const lat = Number(raw.lat);
  const lon = Number(raw.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < 43 || lat > 46.9 || lon < -1.9 || lon > 2.0) return null;
  const id = String(raw.id ?? "");
  if (!id) return null;
  return {
    id,
    family: String(raw.family ?? "unknown"),
    assertionType: String(raw.assertionType ?? "unknown"),
    severity: Math.min(5, Math.max(1, Number(raw.severity) || 1)),
    observedAt: String(raw.observedAt ?? ""),
    lat, lon,
    orgId: raw.orgId == null ? null : Number(raw.orgId),
    sourceId: String(raw.sourceId ?? ""),
    dept: raw.dept == null ? null : String(raw.dept),
  };
}

export async function fetchLiveAttacks(url: string, signal?: AbortSignal): Promise<LiveAttack[]> {
  const res = await fetch(url, signal === undefined ? undefined : { signal });
  if (!res.ok) throw new Error(`live map snapshot: HTTP ${res.status}`);
  const body = await res.json() as { attacks?: unknown };
  if (!Array.isArray(body.attacks)) throw new Error("live map snapshot: invalid payload");
  return mergeAttacks([], body.attacks.map((a) => normalizeAttack(a as Record<string, unknown>)).filter((a): a is LiveAttack => a !== null));
}

/** Curseur du flux live : survit à une fermeture/réouverture (stop/start de la carte). */
let maxAttackId: number | undefined;

/** Retourne une fonction de fermeture, même si EventSource est absent (SSR). */
export function connectAttackStream(
  url: string,
  onAttack: (attack: LiveAttack) => void,
  onStatus?: (etat: "open" | "error" | "closed") => void,
): () => void {
  if (typeof EventSource === "undefined") return () => {};
  let closed = false;
  const streamUrl = maxAttackId === undefined
    ? url
    : `${url}${url.includes("?") ? "&" : "?"}sinceId=${encodeURIComponent(maxAttackId)}`;
  const source = new EventSource(streamUrl);
  source.onopen = () => {
    if (!closed) onStatus?.("open");
  };
  source.onerror = () => {
    if (closed) return;
    onStatus?.(source.readyState === 2 ? "closed" : "error");
  };
  source.addEventListener("attack", (raw) => {
    if (closed) return;
    try {
      const attack = normalizeAttack(JSON.parse((raw as MessageEvent).data) as Record<string, unknown>);
      if (attack) {
        const id = Number(attack.id);
        if (Number.isSafeInteger(id) && id > 0) maxAttackId = Math.max(maxAttackId ?? 0, id);
        onAttack(attack);
      }
    } catch {
      // Trame invalide : le flux continue, une attaque mal formée ne tue pas la carte.
    }
  });
  return () => {
    if (closed) return;
    closed = true;
    source.close();
  };
}
