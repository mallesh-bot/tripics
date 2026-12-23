// The living meadow: a painted scene cut into layers and stirred on the graphics card.
// Two canvases share the same wind, one behind the door and one in front of it, so they always line up.
const VERT = 'attribute vec2 p;varying vec2 v;void main(){v=p*.5+.5;gl_Position=vec4(p,0.,1.);}';

const HEAD = `precision highp float;
varying vec2 v;
uniform float t, k, aspect, plate; // time, how far the door has travelled, screen shape, picture shape
uniform vec2 m; // mouse
uniform vec4 rip[8]; // rings on the lake: x, y, age, reach
uniform sampler2D land, mask; // mask: red water, green blossom trees, blue flowers and grass
float h(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fb(vec2 p){return n(p)*.55+n(p*2.1+7.)*.3+n(p*4.3+3.)*.15;}
vec2 fit(float z,vec2 o){vec2 u=v-.5;if(aspect>plate){u.y*=plate/aspect;u.y-=(1.-plate/aspect)*.18;}else u.x*=aspect/plate;return u/(1.05*z)+.5+o;}
vec4 at(sampler2D s,vec2 u){return texture2D(s,vec2(u.x,1.-u.y));}
float wind(vec2 u){return fb(vec2(u.x*3.-t*.32,u.y*2.+t*.06));}
vec2 stir(vec2 u,vec4 ms,float w){
  float crown=sin(t*.9+u.x*20.)*.0036+sin(t*2.3+u.x*60.+u.y*40.)*.0009;
  float stem=sin(t*1.35+u.x*13.+u.y*9.)*.0021+sin(t*2.6+u.x*41.+u.y*23.)*.0006;
  return vec2(ms.g*crown*(.45+w)+ms.b*stem*(.3+w*1.3)*(.5+smoothstep(.27,0.,u.y)),ms.g*sin(t*1.7+u.x*52.)*.0008);
}
`;

const BACK = `${HEAD}uniform sampler2D sky;
void main(){
  vec2 su=fit(1.+k*.02,m*.004),bp=su*vec2(8.*plate,8.);
  vec2 q=vec2((su.x-.5)*plate/1.7778*.9+.5-sin(t*.033)*.064,(su.y-.5)*.9+.5)+(vec2(fb(bp+t*.02),fb(bp+31.-t*.017))-.5)*.005;
  vec3 c=at(sky,q).rgb; // shown a little enlarged, so the clouds can drift both ways without reaching an end
  vec2 u=fit(1.+k*.05,m*.008);vec4 ms=at(mask,u);float w=wind(u),ring=0.;vec2 d=stir(u,ms,w);
  if(ms.r>.3){
    float far=clamp((.35-u.y)*8.,.12,1.);vec2 r=vec2(u.x*22.*plate,u.y*210.);
    float a=n(r+vec2(t*.35,t*.8))-.5,b=n(r*2.3-vec2(t*.5,-t*1.2))-.5;
    d=vec2(a*.006+b*.003,(a+b)*.006)*far*ms.r;
    for(int i=0;i<8;i++){
      vec4 r0=rip[i];if(r0.z<=0.||r0.z>=1.)continue;
      vec2 e=(u-r0.xy)*vec2(plate,4.6);float l=length(e),R=r0.z*r0.w,fade=1.-r0.z;
      float x1=(l-R)/(.006+.02*r0.z),x2=(l-R*.55)/.01;
      float wave=sin((l-R)*420.)*exp(-x1*x1)*fade+sin((l-R*.55)*420.)*exp(-x2*x2)*fade*.7;
      ring+=wave;d+=normalize(e+1e-5)*vec2(.0045,.0022)*wave*ms.r;
    }
    if(at(mask,u+d).r<.3)d*=.15;
  }
  vec4 g=at(land,u+d);vec3 col=g.rgb*(1.+smoothstep(.5,.78,w)*.1*ms.b);
  if(ms.r>.3){
    float s=n(vec2(u.x*150.*plate,u.y*620.)+vec2(t*.7,-t*1.6))*n(vec2(u.x*90.*plate-t,u.y*400.));
    col+=(vec3(.95,.97,1.)*max(ring,0.)*.34-max(-ring,0.)*vec3(.12,.14,.12)+vec3(1.,.97,.9)*smoothstep(.64,.88,s)*.45)*ms.r;
  }
  gl_FragColor=vec4(c*(1.-g.a)+col,1.);
}`;

const FRONT = `${HEAD}uniform sampler2D twigs;
uniform vec3 ground; // height of the door's foot, how much it hides, size of the tufts
void main(){
  vec2 u=fit(1.+k*.05,m*.008);vec4 ms=at(mask,u);vec2 p=u+stir(u,ms,wind(u));vec4 f=at(land,p);
  float x=p.x*plate,blade=pow(n(vec2(x*190.,3.)),1.6)*.6+pow(n(vec2(x*70.,8.)),2.)*.55+n(vec2(x*17.,5.))*.35;
  float petal=clamp(smoothstep(.03,.12,max(f.r,f.b)-f.g)+smoothstep(.72,.86,min(f.r,min(f.g,f.b))),0.,1.);
  float top=ground.x+(.05*blade+.034*petal*n(vec2(x*26.,1.)))*ground.z;
  f*=(1.-smoothstep(-.0035,.0035,v.y-top))*ground.y;
  vec2 q=fit(1.+k*.10,m*.026+vec2(0.,k*.05));float e=abs(q.x-.5)*2.;
  vec2 s=vec2(sin(t*.8+q.y*6.)*.0035,sin(t*1.05+q.x*9.)*.0045+sin(t*2.1+q.x*30.)*.001)*(1.15-e*.8)*1.5;
  vec4 b=at(twigs,q+s);
  gl_FragColor=f*(1.-b.a)+b;
}`;

/** One canvas showing one shader over a set of pictures ({ uniform: image }). Throws where WebGL is unavailable. */
function layer(canvas, frag, pictures, opts) {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, ...opts });
  if (!gl) throw new Error('WebGL unavailable');
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader failed');
    gl.attachShader(program, s);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'link failed');
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const p = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(p);
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  Object.entries(pictures).forEach(([name, img], i) => {
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, wrap, gl.CLAMP_TO_EDGE);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.LINEAR);
    gl.uniform1i(gl.getUniformLocation(program, name), i);
  });
  const at = Object.fromEntries(['t', 'k', 'm', 'aspect', 'plate', 'rip', 'ground'].map((u) => [u, gl.getUniformLocation(program, u)]));
  const plate = pictures.land.width / pictures.land.height;
  return {
    size(w, h) {
      canvas.width = Math.round(w);
      canvas.height = Math.round(h);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform1f(at.aspect, w / h);
      gl.uniform1f(at.plate, plate);
    },
    draw({ t, k, mx, my, rings, ground }) {
      gl.uniform1f(at.t, t);
      gl.uniform1f(at.k, k);
      gl.uniform2f(at.m, mx, -my);
      if (at.rip) gl.uniform4fv(at.rip, rings);
      if (at.ground) gl.uniform3f(at.ground, ...ground);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

export function createMeadow(backCanvas, frontCanvas, { sky, land, mask, twigs }) {
  const layers = [layer(backCanvas, BACK, { sky, land, mask }), layer(frontCanvas, FRONT, { land, mask, twigs })];
  return {
    size: (w, h) => layers.forEach((l) => l.size(w, h)),
    draw: (state) => layers.forEach((l) => l.draw(state)),
  };
}
