// sha256 3979e81851f6c87102c1ce04a701b86bc2f4ba3a0f115ee853b8b81677c22cd9 of the lines after the next: factory-cli src/demo/skeleton/demo-notice.js, copied by its scripts/demo-notice-copy.mjs. Never edit here.
export const NOTICE_VERSION = '3979e818';
// The banner of our demos: fixed at the bottom, one line on a computer, two on a phone. The only place for its text, look and
// behaviour: a new demo builds it in (demoNotice() in vite.config.js, withDemoNotice(html) in any other build), and the hosting
// Worker adds this very file to the recent demos on its list. No imports, plain strings: it runs in Node and in a Worker, and
// their bundlers cannot change what the page gets. Rules: .ai/pipeline/demo-notice.md

const TEXT = 'Este sitio es una demostración: puede tener errores y se puede modificar todo lo que necesites.';
/** The same sentence in the room a phone has; a narrow one leaves out its last words, so it stays on two lines. */
const TEXT_PHONE = 'Demo: puede tener errores y se puede modificar<span class="more"> a tu gusto</span>.';
const SITE = 'https://web-express.com.ar';

/** The bar's height; a page's own fixed things may use it: bottom: calc(1rem + var(--demo-notice, 0px)). */
const HEIGHT = 'calc(44px + env(safe-area-inset-bottom, 0px))';
const TAG = 'wx-demo-notice', ROOM = 'wx-demo-room';

// Our logo (logo.svg of web-express.com.ar), its gold readable on the bar's own dark ground.
const LOGO = '<svg viewBox="298 184 514 526" width="17" height="17" aria-hidden="true"><path fill="#d9bf87" fill-rule="evenodd" d="M298 292C298 232 346 184 406 184L704 184C764 184 812 232 812 292L812 710 700 660 700 446C700 410 676 379 642 369L443 309C418 301 392 320 392 347L392 660 298 710ZM444 374L617 426C646 435 666 462 666 493L666 642 444 642Z"/></svg>';

// In a shadow root, so neither side's rules reach the other. The bar has its own ground: readable on any page. Only the link
// and the button take clicks. `!important` on the host: a page's `*` or `body > *` rule would win otherwise.
const STYLE = `:host{all:initial!important;position:fixed!important;inset:auto 0 0!important;z-index:2147483000!important;display:block!important;height:${HEIGHT}!important;pointer-events:none!important;contain:layout style}
.bar{box-sizing:border-box;height:100%;display:none;align-items:center;justify-content:center;gap:20px;padding:0 max(56px,env(safe-area-inset-right,0px)) env(safe-area-inset-bottom,0px) max(56px,env(safe-area-inset-left,0px));background:#14161a;color:#ebe9e4;border-top:1px solid #3a3d44;font:400 13px/16px system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;-webkit-text-size-adjust:100%;text-size-adjust:100%}
p{margin:0}
.phone{display:none}
a{flex:none;display:flex;align-items:center;gap:7px;height:44px;padding:0 6px;color:#fff;font-weight:600;text-decoration:none;white-space:nowrap;pointer-events:auto}
.by{color:#b9b6ae;font-weight:400}
a:hover{text-decoration:underline;text-underline-offset:3px}
button{position:absolute;top:0;right:max(4px,env(safe-area-inset-right,0px));width:44px;height:44px;margin:0;padding:0;display:grid;place-items:center;border:0;background:none;color:#fff;cursor:pointer;pointer-events:auto;-webkit-tap-highlight-color:transparent}
button[hidden]{display:none}
button:hover{background:#2b2e35}
a:focus-visible,button:focus-visible{outline:2px solid #d9bf87;outline-offset:-4px}
@media (max-width:899px){.bar{justify-content:space-between;gap:8px;padding-left:max(12px,env(safe-area-inset-left,0px));padding-right:calc(44px + env(safe-area-inset-right,0px));font-size:12px;line-height:15px}.wide{display:none}.phone{display:inline}a{gap:4px;padding:0 2px}button{right:env(safe-area-inset-right,0px)}}
@media (max-width:411px){.more{display:none}}
@media (max-width:389px){.bar{gap:4px;padding-left:max(8px,env(safe-area-inset-left,0px))}a{gap:3px;padding:0}a svg{width:13px}.by{font-size:11px}}
@media print{:host{display:none!important}}`;
// The last thing in the bar. On a slow line the page can arrive cut inside the sentence, and the browser draws what it has: the
// centred line then widened in view. So the bar is drawn only once all of it is there.
const WHOLE = '<style>.bar{display:flex}</style>';

// In the page, right after the bar. Without it the bar stands, only without the X.
// - __demoNotice 'off': our tools that take pictures of the page itself (src/demo/draw-anyway.js).
// - An older phone without declarative shadow roots gets the bar here.
// - What the page itself keeps at the bottom and says or does something goes up by the bar's height, with what stands right above it:
//   fixed, sticky, or anything inside a fixed or sticky frame as high as the screen. A frame that sticks to the top is judged by
//   where it will be held, before it is seen, and hidden captions too, so nothing jumps later. Not what a script moves inside a frame.
//   A move is measured: one that does not bring exactly that, or lays the thing over its neighbour or the page's top bar, is taken back.
//   Text that hangs below the screen already goes up by that much more (at most 48 px).
// - A frame that scrolls by itself (a menu) gets the room at its own end; a menu of text alone that is full gets it too, and scrolls.
// - It looks only when the page has stood still for 200 ms, never while it moves. The whole page is read once, and again after `load`
//   and a new size; every other look reads the few texts and controls that stand in a held frame or have no box yet, and what is
//   inside an element that came or changed its class since.
// - Closed: kept for this visit (session storage). The room at the end goes once nobody looks at it, so no line jumps.
const SCRIPT = `(()=>{
const d=document,root=d.documentElement,bar=d.querySelector('${TAG}'),room=d.querySelector('${ROOM}'),KEY='${TAG}';
if(!bar)return;
if(window.__demoNotice==='off'){bar.remove();return}
const tpl=bar.querySelector('template');
if(tpl&&!bar.shadowRoot){bar.attachShadow({mode:'open'}).append(tpl.content);tpl.remove()}
const ui=bar.shadowRoot,x=ui&&ui.querySelector('button');
if(!x)return;
const gone=()=>{bar.remove();root.style.setProperty('--demo-notice','0px')};
try{if(sessionStorage.getItem(KEY)){gone();room&&room.remove();return}}catch(e){}
x.hidden=false;
const CONTROLS='a[href],button,[role=button],input,select,textarea,summary',moved=new Map();
let left=new WeakSet(),grows=new WeakSet(),known=new Set(),changed=new Set([d.body]),timer=0,moving=0;
const box=(e)=>e.getBoundingClientRect(),hits=(a,b)=>a.left<b.right-1&&b.left<a.right-1&&a.top<b.bottom-1&&b.top<a.bottom-1;
const css=(e)=>getComputedStyle(e),px=(v)=>parseFloat(v)||0,small=(e)=>box(e).height<=innerHeight*.75;
const down=(r,by)=>({left:r.left,right:r.right,top:r.top+by,bottom:r.bottom+by});
const says=(e)=>e!==bar&&e!==room&&(e.matches(CONTROLS)||[...e.childNodes].some((n)=>n.nodeType===3&&n.data.trim()))&&!e.closest('script,style,noscript,dialog');
const toHeld=(f,c)=>{
  if(c.position==='fixed'||c.bottom!=='auto')return 0;
  const p=f.parentElement,own=css(p);
  return box(p).height-px(own.paddingTop)-px(own.paddingBottom)-box(f).height>8?px(c.top)-box(f).top:null;
};
const placeOf=(leaf,loose)=>{
  let inner=null,flow=null,still=true,scroller=null;
  const way=[];
  for(let e=leaf;e&&e!==d.body&&e!==root;e=e.parentElement){
    if(loose.has(e))break;
    way.push(e);
    const c=css(e),low=small(e);
    if(!low&&/auto|scroll/.test(c.overflowY)&&e.scrollHeight>e.clientHeight+1)scroller=e;
    const shift=c.position==='fixed'||c.position==='sticky'?toHeld(e,c):null;
    if(shift!==null){
      if(low&&box(e).height)return{b:e,shift,key:Math.abs(shift)>1?e:null};
      if(scroller)return{pad:scroller};
      const b=still?inner||flow:null;
      return{b,shift,key:c.position==='sticky'&&c.bottom==='auto'?e:null,full:e};
    }
    if(low){if(c.position==='absolute'){inner=e;still=true}else flow=e}else if(c.transform!=='none')still=false;
  }
  if(scroller&&root.scrollHeight<=innerHeight+60)return{pad:scroller};
  for(const e of way)loose.add(e);
  return null;
};
const keep=(e)=>{const{translate,marginBottom,paddingBottom,overflowY}=e.style;moved.set(e,{translate,marginBottom,paddingBottom,overflowY})};
const lift=(e,h)=>{
  const s=e.style,transition=s.transition,own=css(e),top=box(e).top;
  keep(e);
  s.setProperty('transition','none','important');
  if(own.translate==='none')s.translate='0 -'+h+'px';else s.marginBottom=px(own.marginBottom)+h+'px';
  const rose=Math.abs(top-h-box(e).top)<1.5;
  s.transition=transition;
  return rose;
};
const lower=(e)=>{Object.assign(e.style,moved.get(e));moved.delete(e)};
const back=()=>{for(const e of[...moved.keys()])lower(e);left=new WeakSet();grows=new WeakSet()};
const pad=(e,h)=>{
  if(moved.has(e)||grows.has(e)||box(e).bottom<=innerHeight-h)return;
  const high=box(e).height,own=css(e);
  keep(e);
  e.style.paddingBottom=px(own.paddingBottom)+h+'px';
  if(!/auto|scroll/.test(own.overflowY)){
    e.style.overflowY='auto';
    if(e.scrollHeight<=e.clientHeight+1)e.style.overflowY=moved.get(e).overflowY;
  }
  if(Math.abs(box(e).height-high)>1){lower(e);grows.add(e)}
};
const clear=()=>{
  if(!bar.isConnected)return;
  const me=box(bar),h=me.height,found=new Map(),above=[],loose=new Set();
  if(!h||innerHeight<200)return;
  for(const e of known){
    if(!e.isConnected){known.delete(e);continue}
    const r=box(e);
    if(!r.width||!r.height)continue;
    const at=placeOf(e,loose);
    if(!at){known.delete(e);continue}
    if(at.pad){pad(at.pad,h);continue}
    if(!at.b||[...moved.keys()].some((m)=>m.contains(at.b))||left.has(at.b)||r.top+at.shift>=innerHeight||r.bottom+at.shift<=0)continue;
    for(const m of[...moved.keys()])if(at.b.contains(m))lower(m);
    const plain=css(at.b).transform==='none'&&css(e).transform==='none',by=h+(plain?Math.min(48,Math.max(0,Math.ceil(r.bottom+at.shift-innerHeight))):0);
    const twin=found.get(at.b);
    if(twin){twin.by=Math.max(twin.by,by);continue}
    at.r=down(box(at.b),at.shift);at.by=by;
    if(!at.key&&at.r.bottom<=innerHeight*.4)above.push(at.r);else found.set(at.b,at);
  }
  const taken=[{r:me}],group=new Map();
  for(let again=true;again;){
    again=false;
    for(const[b,at]of found){
      const under=group.has(b)?[]:taken.filter((t)=>(t.r===me||t.key===at.key)&&hits(at.r,t.r));
      if(!under.length)continue;
      at.by=Math.max(at.by,...under.map((t)=>t.by||0));
      const own=box(b);
      group.set(b,[...b.parentElement.children].filter((o)=>o!==b&&hits(box(o),own)));
      taken.push({r:down(at.r,-at.by),key:at.key,by:at.by});again=true;
    }
  }
  const refused=[],refuse=(b)=>{lower(b);left.add(b);refused.push(found.get(b).full)};
  const failed=[...group.keys()].filter((b)=>!lift(b,found.get(b).by));
  const bad=(b)=>{const r=box(b),there=down(r,found.get(b).shift);return there.top<0||above.some((t)=>hits(there,t))
    ||[...b.parentElement.children].some((o)=>o!==b&&!moved.has(o)&&!group.get(b).includes(o)&&hits(box(o),r))};
  failed.forEach(refuse);
  for(let again=true;again;){
    again=false;
    for(const b of group.keys())if(moved.has(b)&&bad(b)){refuse(b);again=true}
  }
  for(const f of new Set(refused))if(f&&css(f).position==='fixed'&&!f.querySelector('canvas,video,img'))pad(f,h);
};
const look=()=>{
  for(const top of changed)if(top.isConnected)for(const e of[top,...top.querySelectorAll('*')])if(says(e))known.add(e);
  changed.clear();
  clear();
};
// One timer: a page that changes all the time does not push the look away, one that moves does.
const soon=(ms)=>{if(!timer)timer=setTimeout(()=>{
  timer=0;
  const wait=moving+200-performance.now();
  if(wait>0)soon(wait);else(window.requestIdleCallback||setTimeout)(look);
},ms)};
const watch=new MutationObserver((list)=>{
  for(const m of list){
    if(m.type==='attributes'){if(m.target!==d.body)changed.add(m.target);soon(400)}
    else for(const n of m.addedNodes)if(n.nodeType===1&&n!==bar&&n!==room){changed.add(n);soon(400)}
  }
});
watch.observe(d.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class','hidden','open']});
const onScroll=()=>{moving=performance.now();soon(200)},onClick=()=>setTimeout(soon,400,0),onLoad=()=>{changed.add(d.body);soon(0)};
// A phone's address bar comes and goes while one scrolls: that is no new layout, and nothing may drop and rise again for it.
let wide=innerWidth,high=innerHeight;
const onResize=()=>{
  if(innerWidth!==wide||Math.abs(innerHeight-high)>120){wide=innerWidth;high=innerHeight;back();changed.add(d.body)}
  soon(200);
};
const EVENTS=[['scroll',onScroll],['click',onClick],['resize',onResize],['load',onLoad]];
for(const[name,fn]of EVENTS)addEventListener(name,fn,{passive:true,capture:true});
requestAnimationFrame(look);
const dropRoom=()=>{if(scrollY+innerHeight<=root.scrollHeight-room.offsetHeight){removeEventListener('scroll',dropRoom);room.remove()}};
x.addEventListener('click',()=>{
  try{sessionStorage.setItem(KEY,'closed')}catch(e){}
  clearTimeout(timer);watch.disconnect();
  for(const[name,fn]of EVENTS)removeEventListener(name,fn,{capture:true});
  if(room)room.style.height=room.offsetHeight+'px';
  back();gone();
  if(room){addEventListener('scroll',dropRoom,{passive:true});dropRoom()}
});
})()`;

/** What stands in the head: the height, for the page's own fixed things, and the room at the end of the page. */
export const NOTICE_HEAD = `<style data-demo-notice>:root{--demo-notice:${HEIGHT}}${ROOM}{display:block;height:var(--demo-notice);pointer-events:none}@media print{${ROOM}{display:none}}</style>`;
/** What stands at the end of the body: the room, the bar and its script. */
export const NOTICE_BODY = `<${ROOM} aria-hidden="true"></${ROOM}><${TAG} data-demo-notice role="complementary" aria-label="Aviso: sitio de demostración" lang="es-AR"><template shadowrootmode="open"><style>${STYLE}</style><div class="bar"><p><span class="wide">${TEXT}</span><span class="phone">${TEXT_PHONE}</span></p><a href="${SITE}" target="_blank" rel="noopener" aria-label="Hecho por Web Express (se abre en una pestaña nueva)"><span class="by">Hecho por</span>${LOGO}<span>Web Express</span></a><button type="button" hidden aria-label="Cerrar aviso"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 2.5l11 11M13.5 2.5l-11 11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div>${WHOLE}</template></${TAG}><script data-demo-notice>${SCRIPT}</script>`;

/** Whether a page already carries the banner: it never gets a second one. */
export const hasDemoNotice = (html) => html.includes(`<${TAG}`);

/** Whether a content security policy stops the bar's own style or script: half a banner (no look, no X) is worse than none. */
export const forbidsInline = (policies) => policies.split(',').some((policy) => {
  const rules = Object.fromEntries(policy.split(';').map((rule) => rule.trim().split(/\s+/)).filter(([name]) => name).map(([name, ...values]) => [name.toLowerCase(), values.join(' ')]));
  return ['script-src', 'style-src'].some((name) => {
    const rule = rules[`${name}-elem`] ?? rules[name] ?? rules['default-src'];
    return rule !== undefined && (!rule.includes("'unsafe-inline'") || /'(nonce|sha\d+)-|'strict-dynamic'/.test(rule));
  });
});
const policiesIn = (html) => [...html.matchAll(/<meta\b[^>]*http-equiv=["']?content-security-policy["']?[^>]*>/gi)].map(([tag]) => /\bcontent="([^"]*)"|\bcontent='([^']*)'/i.exec(tag)).map((found) => found?.[1] ?? found?.[2] ?? '');

/** The page with the banner; unchanged when it has one. A page that cannot carry it is an error, never a silent miss. */
export function withDemoNotice(html) {
  if (hasDemoNotice(html)) return html;
  const body = html.lastIndexOf('</body>');
  if (!html.includes('</head>') || body < 0) throw new Error('demo-notice: the page needs </head> and </body>');
  if (policiesIn(html).some(forbidsInline)) throw new Error('demo-notice: the page\'s content security policy forbids inline style or script');
  const ended = `${html.slice(0, body)}${NOTICE_BODY}\n${html.slice(body)}`;
  return ended.replace('</head>', () => `${NOTICE_HEAD}\n</head>`);
}

/** The page without its banner, of whatever version of this file: for a demo whose client bought the site. */
export const withoutDemoNotice = (html) => html
  .replace(/<style data-demo-notice>[\s\S]*?<\/style>\n?/, '')
  .replace(new RegExp(`<${ROOM}[\\s\\S]*?<script data-demo-notice>[\\s\\S]*?</script>\\n?`), '');

/** Build step (vite.config.js). `sold: true`: the site was bought, it carries no banner. */
export const demoNotice = ({ sold = false } = {}) => ({
  name: 'demo-notice',
  transformIndexHtml: { order: 'post', handler: (html) => (sold ? html : withDemoNotice(html)) },
});
