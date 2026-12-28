// Potluck's components, loaded into apps as `ui`. Preact (the same API as React) with HTM, so an app's code runs as
// it was saved: html`<${Button} onClick=${save}>Save<//>`. Looks are in ui.css. `npm run ui` builds web/ui/.
// Every app gets changes made here at once. A change that could break an app needs a new number: web/ui/2.js.
import * as preact from 'preact/compat';
import { createRoot } from 'preact/compat/client';
import htm from 'htm';
import icons from 'virtual:icons';

const { createElement, forwardRef, useEffect, useRef, useState } = preact;

// HTM draws something odd when a tag isn't closed. Say so instead, once per template.
const checked = new WeakSet();
function check(strings) {
  if (checked.has(strings)) return;
  checked.add(strings);
  const open = [], text = strings.join('\u0001').replace(/<!--[\s\S]*?-->/g, '');
  const name = (tag) => (tag[0] === '\u0001' ? 'a component' : `<${tag}>`);
  for (const [, close, tag, self] of text.matchAll(/<(\/?)([^\s>/]*)(?:"[^"]*"|'[^']*'|[^>"'])*?(\/?)>/g)) {
    if (!close) { if (!self) open.push(tag); continue; }
    const last = open.pop();
    if (last === undefined) throw new Error(`html: <${tag ? `/${tag}` : '//'}> closes nothing`);
    if (tag && tag[0] !== '\u0001' && tag !== last) throw new Error(`html: ${name(last)} is closed by </${tag}>`);
  }
  if (open.length) throw new Error(`html: ${name(open.at(-1))} is never closed. Close a component with <//>, and a tag like <br> with <br />`);
}
const build = htm.bind((type, props, ...children) => {
  if (type === undefined || type === null) throw new Error('html: a component is undefined. Take it from `ui` first: const { Button } = ui');
  return createElement(type, props, ...children);
});
export function html(strings, ...values) { check(strings); return build(strings, ...values); }

// Draw the app: mount(App), into <div id="app"> or the element given.
export function mount(App, into = document.getElementById('app') ?? document.body) { createRoot(into).render(createElement(App)); }

// The rows of a db.live, kept up to date: useLive({ items: 'will.items' })?.items. Null until the first answer.
export function useLive(wanted) {
  const [rows, setRows] = useState(null);
  useEffect(() => db.live(wanted, setRows), [JSON.stringify(wanted)]);
  return rows;
}

const cls = (...parts) => parts.filter(Boolean).join(' ');
const styled = (tag, base) => forwardRef(({ className, class: more, ...props }, ref) => createElement(tag, { ref, className: cls(base, className, more), ...props }));

// variant: default, outline or ghost. size: default, sm or icon (square, 44px).
export const Button = forwardRef(({ variant = 'default', size = 'default', type = 'button', className, class: more, ...props }, ref) =>
  createElement('button', { ref, type, className: cls('ui-button', `ui-button-${variant}`, size !== 'default' && `ui-button-${size}`, className, more), ...props }));
export const Card = styled('div', 'ui-card');
export const CardHeader = styled('div', 'ui-card-header');
export const CardTitle = styled('h3', 'ui-card-title');
export const CardDescription = styled('p', 'ui-card-description');
export const CardContent = styled('div', 'ui-card-content');
// variant: default, secondary, outline or destructive.
export function Badge({ variant = 'default', className, class: more, ...props }) { return createElement('div', { className: cls('ui-badge', `ui-badge-${variant}`, className, more), ...props }); }
export const Input = styled('input', 'ui-input');
export const Textarea = styled('textarea', 'ui-input ui-textarea');

// A Lucide icon by name, the size of the text beside it unless given: <${Icon} name="flame" size=${24} />. `spin` turns it.
export const iconNames = Object.keys(icons);
export function Icon({ name, size = '1em', spin, className, class: more, ...props }) {
  const known = Object.hasOwn(icons, name), said = useRef(false);
  if (!known && !said.current) { said.current = true; setTimeout(() => { throw new Error(`Icon: no icon "${name}" in the library (ui.iconNames lists them)`); }); }
  return createElement('svg', { xmlns: 'http://www.w3.org/2000/svg', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': props['aria-label'] ? undefined : true, className: cls('ui-icon', spin && 'ui-spin', className, more), ...props }, ...(known ? icons[name] : []).map(([tag, attrs]) => createElement(tag, attrs)));
}

export const { createContext, createPortal, Fragment, memo, useCallback, useContext, useId, useLayoutEffect, useMemo, useReducer } = preact;
export { createElement, forwardRef, useEffect, useRef, useState };
