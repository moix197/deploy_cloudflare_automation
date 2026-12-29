// sha256 c03ec664b44265c4aa9214450a0d089828b639b5b2e8462b11f81c85f2bfca77 of the lines after the next: factory-cli src/demo/skeleton/demo-notice.js, copied by its scripts/demo-notice-copy.mjs. Never edit here.
export const NOTICE_VERSION = 'c03ec664';
// The banner of our demos: fixed at the bottom, one line on a computer, two on a phone. The only place for its text, look and
// behaviour: a new demo builds it in (demoNotice() in vite.config.js, withDemoNotice(html) in any other build), and the hosting
// Worker adds this very file to the recent demos on its list. No imports, plain strings: it runs in Node and in a Worker, and
// their bundlers cannot change what the page gets. Rules: .ai/pipeline/demo-notice.md

const TEXT = 'Este sitio es una demostración: puede tener errores y se adapta a lo que tu negocio necesite.';
/** The same sentence in the room a phone has. */
const TEXT_PHONE = 'Es una demostración: puede tener errores y se adapta a tu negocio.';
const SITE = 'https://web-express.com.ar';

/** The bar's height; a page's own fixed things may use it: bottom: calc(1rem + var(--demo-notice, 0px)). */
const HEIGHT = 'calc(44px + env(safe-area-inset-bottom, 0px))';
const TAG = 'wx-demo-notice', ROOM = 'wx-demo-room';

// Our logo (logo.svg of web-express.com.ar), its gold readable on the bar's own dark ground.
const LOGO = '<svg viewBox="298 184 514 526" width="17" height="17" aria-hidden="true"><path fill="#d9bf87" fill-rule="evenodd" d="M298 292C298 232 346 184 406 184L704 184C764 184 812 232 812 292L812 710 700 660 700 446C700 410 676 379 642 369L443 309C418 301 392 320 392 347L392 660 298 710ZM444 374L617 426C646 435 666 462 666 493L666 642 444 642Z"/></svg>';

// In a shadow root, so neither side's rules reach the other. The bar has its own ground: readable on any page. Only the link
// and the button take clicks. `!important` on the host: a page's `*` or `body > *` rule would win otherwise.
const STYLE = `:host{all:initial!important;position:fixed!important;inset:auto 0 0!important;z-index:2147483000!important;display:block!important;height:${HEIGHT}!important;pointer-events:none!important;contain:layout style}
.bar{box-sizing:border-box;height:100%;display:flex;align-items:center;justify-content:center;gap:20px;padding:0 max(56px,env(safe-area-inset-right,0px)) env(safe-area-inset-bottom,0px) max(56px,env(safe-area-inset-left,0px));background:#14161a;color:#ebe9e4;border-top:1px solid #3a3d44;font:400 13px/16px system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;-webkit-text-size-adjust:100%;text-size-adjust:100%}
p{margin:0}
.phone{display:none}
a{flex:none;display:flex;align-items:center;gap:7px;height:44px;padding:0 6px;color:#fff;font-weight:600;text-decoration:none;white-space:nowrap;pointer-events:auto}
a:hover{text-decoration:underline;text-underline-offset:3px}
button{position:absolute;top:0;right:max(4px,env(safe-area-inset-right,0px));width:44px;height:44px;margin:0;padding:0;display:grid;place-items:center;border:0;background:none;color:#fff;cursor:pointer;pointer-events:auto;-webkit-tap-highlight-color:transparent}
button[hidden]{display:none}
button:hover{background:#2b2e35}
a:focus-visible,button:focus-visible{outline:2px solid #d9bf87;outline-offset:-4px}
@media (max-width:899px){.bar{justify-content:space-between;gap:8px;padding-left:max(12px,env(safe-area-inset-left,0px));padding-right:max(48px,env(safe-area-inset-right,0px));font-size:12px;line-height:15px}.wide{display:none}.phone{display:inline}a{gap:5px;padding:0 4px}}
@media print{:host{display:none!important}}`;

// In the page, right after the bar. Without it the bar stands, only without the X.
// - __demoNotice 'off': our tools that take pictures of the page itself (src/demo/draw-anyway.js).
// - An older phone without declarative shadow roots gets the bar here.
// - What the page itself keeps at the bottom (fixed, sticky to the bottom, or placed in a fixed frame) and says or does something
//   goes up by the bar's height, with what stands right above it; captions hidden until their turn too, so none jumps later.
//   Not what a script moves inside a frame. A move is measured: one that does not bring exactly that, or lays the thing over
//   its neighbour or the page's top bar, is taken back.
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
let left=new WeakSet(),timer=0;
const box=(e)=>e.getBoundingClientRect(),hits=(a,b)=>a.left<b.right-1&&b.left<a.right-1&&a.top<b.bottom-1&&b.top<a.bottom-1;
const css=(e)=>getComputedStyle(e),small=(e)=>box(e).height<=innerHeight*.75;
const says=(e)=>e.matches(CONTROLS)||[...e.childNodes].some((n)=>n.nodeType===3&&n.data.trim());
const blockOf=(leaf)=>{
  let inner=null,still=true;
  for(let e=leaf;e&&e!==d.body&&e!==root;e=e.parentElement){
    const c=css(e);
    if(c.position==='fixed'||(c.position==='sticky'&&c.bottom!=='auto')){
      const b=box(e);
      return b.height&&small(e)?e:still?inner:null;
    }
    if(c.position==='absolute'&&small(e)){inner=e;still=true}else if(c.transform!=='none')still=false;
  }
  return null;
};
const lift=(e,h)=>{
  const s=e.style,was={translate:s.translate,marginBottom:s.marginBottom},transition=s.transition,own=css(e),top=box(e).top;
  s.setProperty('transition','none','important');
  if(own.translate==='none')s.translate='0 -'+h+'px';else s.marginBottom=(parseFloat(own.marginBottom)||0)+h+'px';
  const rose=Math.abs(top-h-box(e).top)<1.5;
  s.transition=transition;
  moved.set(e,was);
  return rose;
};
const lower=(e)=>{Object.assign(e.style,moved.get(e));moved.delete(e)};
const back=()=>{for(const e of[...moved.keys()])lower(e);left=new WeakSet()};
const clear=()=>{
  if(!bar.isConnected)return;
  const me=box(bar),h=me.height,found=new Set(),above=[];
  if(!h||innerHeight<200)return;
  for(const e of d.body.querySelectorAll('*')){
    if(e===bar||e===room||!says(e)||e.closest('script,style,noscript,dialog'))continue;
    const r=box(e);
    if(!r.width||!r.height||r.top>=innerHeight||r.bottom<=0)continue;
    const b=blockOf(e);
    if(!b||moved.has(b)||left.has(b))continue;
    if(box(b).bottom<=innerHeight*.4)above.push(box(b));else found.add(b);
  }
  const taken=[me],group=new Map();
  for(let again=true;again;){
    again=false;
    for(const b of found){
      const r=box(b);
      if(group.has(b)||!taken.some((t)=>hits(r,t)))continue;
      group.set(b,[...b.parentElement.children].filter((o)=>o!==b&&hits(box(o),r)));
      taken.push({left:r.left,right:r.right,top:r.top-h,bottom:r.bottom-h});again=true;
    }
  }
  const failed=[];
  for(const b of group.keys())if(!lift(b,h))failed.push(b);
  const bad=(b)=>{const r=box(b);return r.top<0||above.some((t)=>hits(r,t))||left.has(b)
    ||[...b.parentElement.children].some((o)=>o!==b&&!moved.has(o)&&!group.get(b).includes(o)&&hits(box(o),r))};
  for(const b of failed){lower(b);left.add(b)}
  for(let again=true;again;){
    again=false;
    for(const b of group.keys())if(moved.has(b)&&bad(b)){lower(b);left.add(b);again=true}
  }
};
const soon=(ms)=>{clearTimeout(timer);timer=setTimeout(()=>(window.requestIdleCallback||setTimeout)(clear),ms)};
const onScroll=()=>soon(200),onClick=()=>soon(400),onLoad=()=>soon(0);
const onResize=()=>{back();soon(200)};
const EVENTS=[['scroll',onScroll],['click',onClick],['resize',onResize],['load',onLoad]];
for(const[name,fn]of EVENTS)addEventListener(name,fn,{passive:true});
requestAnimationFrame(clear);
const dropRoom=()=>{if(scrollY+innerHeight<=root.scrollHeight-room.offsetHeight){removeEventListener('scroll',dropRoom);room.remove()}};
x.addEventListener('click',()=>{
  try{sessionStorage.setItem(KEY,'closed')}catch(e){}
  clearTimeout(timer);
  for(const[name,fn]of EVENTS)removeEventListener(name,fn);
  if(room)room.style.height=room.offsetHeight+'px';
  back();gone();
  if(room){addEventListener('scroll',dropRoom,{passive:true});dropRoom()}
});
})()`;

/** What stands in the head: the height, for the page's own fixed things, and the room at the end of the page. */
export const NOTICE_HEAD = `<style data-demo-notice>:root{--demo-notice:${HEIGHT}}${ROOM}{display:block;height:var(--demo-notice);pointer-events:none}@media print{${ROOM}{display:none}}</style>`;
/** What stands at the end of the body: the room, the bar and its script. */
export const NOTICE_BODY = `<${ROOM} aria-hidden="true"></${ROOM}><${TAG} data-demo-notice role="complementary" aria-label="Aviso: sitio de demostración" lang="es-AR"><template shadowrootmode="open"><style>${STYLE}</style><div class="bar"><p><span class="wide">${TEXT}</span><span class="phone">${TEXT_PHONE}</span></p><a href="${SITE}" target="_blank" rel="noopener" aria-label="Web Express, creadores de este sitio (se abre en una pestaña nueva)">${LOGO}<span>Web Express</span></a><button type="button" hidden aria-label="Cerrar aviso"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 2.5l11 11M13.5 2.5l-11 11" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div></template></${TAG}><script data-demo-notice>${SCRIPT}</script>`;

/** Whether a page already carries the banner: it never gets a second one. */
export const hasDemoNotice = (html) => html.includes(`<${TAG}`);

/** The page with the banner; unchanged when it has one. A page without a closing head or body is an error, never a silent miss. */
export function withDemoNotice(html) {
  if (hasDemoNotice(html)) return html;
  const body = html.lastIndexOf('</body>');
  if (!html.includes('</head>') || body < 0) throw new Error('demo-notice: the page needs </head> and </body>');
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
