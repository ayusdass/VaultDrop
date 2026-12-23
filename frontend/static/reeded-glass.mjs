// The home page hero: documents seen through ribbed glass, with a clear lens that follows the pointer.
// It draws only when something moves. Without WebGL the canvas stays hidden and styles.css shows plain ribs.
const hero = document.querySelector(".landing-hero");
const canvas = document.querySelector("#hero-glass");
const look = document.querySelector("#hero-look");
const caption = document.querySelector("#hero-caption");
const still = matchMedia("(prefers-reduced-motion: reduce)");
const MAX_PIXELS = 4_000_000; // Keeps the shader and its texture light on large, dense screens.

const VERTEX = "attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}";
// t: the scene, r: canvas size, m: lens centre and radius, d: device pixels per CSS pixel.
const FRAGMENT = `precision highp float;
uniform sampler2D t; uniform vec2 r; uniform vec3 m; uniform float d;
vec3 S(vec2 p) { return texture2D(t, p / r).rgb; }
void main() {
  vec2 p = vec2(gl_FragCoord.x, r.y - gl_FragCoord.y);
  // Each rib is a cylinder: it mirrors and stretches the strip of the scene behind it, slightly blurred.
  float w = 36. * d, u = fract(p.x / w) * 2. - 1., c = (floor(p.x / w) + .5) * w;
  float x = c - u * w * 1.7;
  vec3 k = vec3(0.);
  for (int i = -3; i <= 3; i++) { float f = float(i); k += S(vec2(x + f * 3. * d, p.y + f * 7. * d)); }
  k /= 7.;
  k *= 1. - .3 * pow(abs(u), 7.);
  k += vec3(.75, .84, 1.) * (.2 * exp(-pow((u + .5) * 4.5, 2.)) + .07 * exp(-pow((u - .7) * 9., 2.)));
  // The lens: a shadow on the ribs, then the sharp scene with edge refraction, colour fringe and highlights.
  vec2 q = p - m.xy;
  float l = length(q), R = m.z, n = l / R;
  k *= 1. - .38 * (1. - smoothstep(R * .86, R * 1.35, length(q - vec2(0., R * .2))));
  vec2 z = m.xy + q * (.9 - .24 * pow(min(n, 1.), 9.));
  vec3 g = vec3(S(z - q * .012 * n).r, S(z).g, S(z + q * .012 * n).b);
  vec2 h = q / max(l, 1.);
  g += smoothstep(.88, 1., n) * (.55 * pow(max(dot(h, vec2(-.6, -.8)), 0.), 2.) + .35 * pow(max(dot(h, vec2(.6, .8)), 0.), 3.));
  g += .13 * smoothstep(.55, 0., length((q / R - vec2(-.3, -.52)) * vec2(1., 2.2)));
  gl_FragColor = vec4(mix(g, k, smoothstep(R - 1.2 * d, R + .6 * d, l)), 1.);
}`;

function program(gl) {
  const result = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(result, shader);
  }
  gl.linkProgram(result);
  return gl.getProgramParameter(result, gl.LINK_STATUS) ? result : null;
}

function drawScene(c, width, height, box) {
  const circle = (x, y, radius, fill) => {
    c.fillStyle = fill;
    c.beginPath();
    c.arc(x, y, radius, 0, 7);
    c.fill();
  };
  const line = (x, y, w, fill, h = 9) => {
    c.fillStyle = fill;
    c.fillRect(x, y, w, h);
  };
  const text = (value, x, y, size, fill, weight = 800) => {
    c.font = `${weight} ${size}px "Rethink Sans", sans-serif`;
    c.fillStyle = fill;
    c.fillText(value, x, y);
  };
  const card = (x, y, angle, w, h, fill, draw) => {
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    c.shadowColor = "rgba(5,10,80,.45)";
    c.shadowBlur = 30;
    c.shadowOffsetY = 18;
    c.fillStyle = fill;
    c.beginPath();
    c.roundRect(-w / 2, -h / 2, w, h, 14);
    c.fill();
    c.shadowColor = "transparent";
    c.clip();
    draw();
    c.restore();
  };

  c.fillStyle = "#1d35e0";
  c.fillRect(0, 0, width, height);
  circle(box.x + box.w * .98, box.y + box.h * .5, box.h * .95, "#4a6bff");
  circle(box.x + box.w * 1.1, box.y + box.h * .75, box.h * .62, "#a9c4ff");
  const scale = Math.min(box.w / 760, box.h / 400) * 1.06;
  c.save();
  c.translate(box.x + box.w / 2, box.y + box.h / 2);
  c.scale(scale, scale);
  card(225, 6, .13, 250, 330, "#ff4f2e", () => {
    c.textAlign = "center";
    text("PASSPORT", 0, -112, 26, "#ffd84d");
    c.textAlign = "left";
    c.lineWidth = 7;
    c.strokeStyle = "#ffd84d";
    c.beginPath();
    c.arc(0, 0, 62, 0, 7);
    c.stroke();
    c.beginPath();
    c.ellipse(0, 0, 26, 62, 0, 0, 7);
    c.moveTo(-62, 0);
    c.lineTo(62, 0);
    c.stroke();
    line(-60, 110, 120, "#ffd84d", 10);
  });
  card(-235, 14, -.12, 290, 310, "#fff", () => {
    line(-129, -139, 258, "#a9c4ff", 218);
    circle(52, -70, 34, "#ffd84d");
    c.fillStyle = "#1d35e0";
    c.beginPath();
    for (const [x, y] of [[-129, 79], [-129, 20], [-52, -52], [10, 14], [50, -18], [129, 50], [129, 79]]) c.lineTo(x, y);
    c.fill();
    text("Lake trip, June", -126, 118, 24, "#0a1250");
  });
  card(0, -8, .02, 280, 372, "#fff", () => {
    text("Lease", -108, -128, 31, "#0a1250");
    text("agreement", -108, -94, 31, "#0a1250");
    [200, 216, 172, 208, 150].forEach((w, i) => line(-108, -62 + i * 23, w, "#a9c4ff"));
    text("Rent  €1,450 a month", -108, 84, 19, "#0a1250", 600);
    c.strokeStyle = "#ff4f2e";
    c.lineWidth = 5;
    c.lineCap = "round";
    c.beginPath();
    c.moveTo(-104, 142);
    c.bezierCurveTo(-70, 80, -60, 120, -76, 142);
    c.bezierCurveTo(-50, 110, -34, 116, -32, 138);
    c.bezierCurveTo(-10, 100, 6, 150, 40, 126);
    c.stroke();
    line(-108, 156, 170, "#0a1250", 3);
  });
  c.restore();
}

const scene = document.createElement("canvas");
let gl;
let uniforms;
let density = 1;
let box;
let lens; // Where the lens is, and where it is heading, in CSS pixels from the canvas corner.
let target;
let touched = false;
let frame = 0;

function setup() {
  gl = canvas.getContext("webgl", {alpha: false});
  const linked = gl && program(gl);
  if (!linked) return false;
  gl.useProgram(linked);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(linked, "a");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  uniforms = Object.fromEntries(["r", "m", "d"].map(name => [name, gl.getUniformLocation(linked, name)]));
  return true;
}

const radius = () => Math.min(130, box.w * .26, box.h * .5);

function paint() {
  gl.uniform2f(uniforms.r, canvas.width, canvas.height);
  gl.uniform1f(uniforms.d, density);
  gl.uniform3f(uniforms.m, lens.x * density, lens.y * density, radius() * density);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function resize() {
  if (canvas.hidden) return;
  const area = canvas.getBoundingClientRect();
  const inner = look.getBoundingClientRect();
  if (!area.width || !area.height) return;
  box = {x: inner.left - area.left, y: inner.top - area.top, w: inner.width, h: inner.height};
  density = Math.min(devicePixelRatio || 1, 2, Math.sqrt(MAX_PIXELS / (area.width * area.height)),
    gl.getParameter(gl.MAX_TEXTURE_SIZE) / Math.max(area.width, area.height));
  canvas.width = scene.width = Math.round(area.width * density);
  canvas.height = scene.height = Math.round(area.height * density);
  gl.viewport(0, 0, canvas.width, canvas.height);
  const context = scene.getContext("2d");
  context.setTransform(density, 0, 0, density, 0, 0);
  drawScene(context, area.width, area.height, box);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, scene);
  if (!touched) lens = target = {x: box.x + box.w * .43, y: box.y + Math.max(radius(), box.h * .5 - 64)};
  paint();
}

function step() {
  frame = 0;
  if (canvas.hidden) return;
  const dx = target.x - lens.x;
  const dy = target.y - lens.y;
  const settled = still.matches || Math.abs(dx) + Math.abs(dy) < .5;
  lens = settled ? target : {x: lens.x + dx * .16, y: lens.y + dy * .16};
  paint();
  if (!settled) frame = requestAnimationFrame(step);
}

function follow(event) {
  // Filling in the form should not pull the lens over to it.
  if (canvas.hidden || !box || event.target.closest(".panel")) return;
  const area = canvas.getBoundingClientRect();
  const within = (value, start, length) => Math.min(start + length, Math.max(start, value));
  // The lens stays over the documents, so it never covers the headline.
  target = {x: within(event.clientX - area.left, box.x, box.w), y: within(event.clientY - area.top, box.y + radius(), box.h - radius())};
  touched = true;
  frame ||= requestAnimationFrame(step);
}

function show(visible) {
  canvas.hidden = caption.hidden = !visible;
}

if (setup()) {
  show(true);
  new ResizeObserver(resize).observe(hero);
  hero.addEventListener("pointermove", follow);
  hero.addEventListener("pointerdown", follow);
  // Phones can take the graphics context away while the tab is in the background.
  canvas.addEventListener("webglcontextlost", event => {
    event.preventDefault();
    show(false);
  });
  canvas.addEventListener("webglcontextrestored", () => {
    show(setup());
    resize();
  });
  // The document titles are drawn with the page font, so draw again once it has loaded.
  document.fonts.load('800 24px "Rethink Sans"').then(resize, () => {});
}
