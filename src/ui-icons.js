/* Small, local SVG vocabulary for editor commands. Labels and shortcuts stay
   on their controls; decorative SVGs never become separate focus targets. */
const paths = {
  'file-plus':'<path d="M14 3H5v18h14V8l-5-5Z M14 3v5h5 M8 14h8 M12 10v8"/>',
  folder:'<path d="M3 7V5h6l2 2h10v13H3V7Z M3 10h18"/>',
  history:'<path d="M3 11a9 9 0 1 1 2.6 7 M3 5v6h6 M12 7v5l3 2"/>',
  save:'<path d="M4 3h13l3 3v15H4V3Z M8 3v6h8V3 M8 21v-7h8v7"/>',
  'save-as':'<path d="M13 21H4V3h13l3 3v5 M8 3v6h8V3 M8 21v-7h4 M14 19l6-6 2 2-6 6-3 1 1-3Z"/>',
  film:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16 M17 4v16 M3 9h4 M3 15h4 M17 9h4 M17 15h4"/>',
  import:'<path d="M14 3H5v18h14v-6 M14 3v5h5l-5-5Z M11 12h11 M14 9l-3 3 3 3"/>',
  export:'<path d="M14 3H5v18h14v-6 M14 3v5h5l-5-5Z M11 12h11 M19 9l3 3-3 3"/>',
  canvas:'<rect x="3" y="5" width="18" height="14" rx="1"/><path d="M8 5v3 M16 5v3 M8 16v3 M16 16v3 M3 10h3 M18 10h3"/>',
  settings:'<path d="M4 6h16 M4 12h16 M4 18h16"/><path d="M8 3v6 M16 9v6 M10 15v6"/>',
  cache:'<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 4 16 4 16 0V5 M4 12v7c0 4 16 4 16 0v-7"/>',
  'video-export':'<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 8v4l4-2-4-2Z M12 16v6 M9 19l3 3 3-3"/>',
  mixer:'<path d="M6 3v7 M6 16v5 M12 3v2 M12 11v10 M18 3v11 M18 20v1"/><rect x="3" y="10" width="6" height="6" rx="1"/><rect x="9" y="5" width="6" height="6" rx="1"/><rect x="15" y="14" width="6" height="6" rx="1"/>',
  'add-above':'<path d="M4 15h16v6H4z M12 2v8 M8 6l4-4 4 4"/>',
  'add-below':'<path d="M4 3h16v6H4z M12 14v8 M8 18l4 4 4-4"/>',
  trash:'<path d="M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7"/>',
  swap:'<path d="M4 7h16l-4-4 M20 17H4l4 4 M20 7l-4 4 M4 17l4-4"/>',
  shift:'<path d="M3 12h18 M7 8l-4 4 4 4 M17 8l4 4-4 4"/>',
  copy:'<rect x="8" y="8" width="12" height="13" rx="1"/><path d="M16 8V3H3v13h5"/>',
  compare:'<rect x="3" y="4" width="7" height="16" rx="1"/><rect x="14" y="4" width="7" height="16" rx="1"/><path d="M5 8h3 M5 12h3 M16 8h3 M16 16h3"/>',
  search:'<circle cx="10" cy="10" r="6"/><path d="m15 15 6 6"/>',
  check:'<path d="m4 12 5 5L20 6"/>',
  star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z"/>',
  plus:'<path d="M12 4v16 M4 12h16"/>',
  undo:'<path d="M4 4v6h6 M4 10c4-6 15-4 15 3 0 4-3 7-8 7"/>',
  redo:'<path d="M20 4v6h-6 M20 10C16 4 5 6 5 13c0 4 3 7 8 7"/>',
  note:'<path d="M5 3h14v18l-7-4-7 4V3Z M8 7h8 M8 11h6"/>',
  'note-marker':'<path d="M4.5 5.5h15L12 19Z" fill="#f0a030" stroke="#ffcc60" stroke-width="1.6"/>',
  scissors:'<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8 8 13 13 M8 16l13-13"/>',
  'scene-cut':'<rect x="2.5" y="5" width="6.5" height="14" rx="1"/><rect x="15" y="5" width="6.5" height="14" rx="1"/><path d="M12 2.5v19 M10 5l2-2.5 2 2.5 M10 19l2 2.5 2-2.5"/>',
  unlink:'<path d="m10 6 2-2a5 5 0 0 1 7 7l-2 2 M14 18l-2 2a5 5 0 0 1-7-7l2-2 M9 15l6-6 M3 3l3 3 M18 18l3 3"/>',
  ripple:'<rect x="2.5" y="6" width="5.5" height="12" rx="1"/><rect x="10" y="6" width="4.5" height="12" rx="1"/><path d="M16.5 12h5 M19 9l2.5 3-2.5 3"/>',
  target:'<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 1v3 M12 20v3 M1 12h3 M20 12h3"/>',
  'locate-playhead':'<path d="M8.5 3h7L12 7.5 8.5 3Z M12 7.5V21 M6.5 9H4v8h2.5 M17.5 9H20v8h-2.5"/>',
  eye:'<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3 M12 14v3"/>',
  download:'<path d="M12 3v12 M8 11l4 4 4-4 M4 16v5h16v-5"/>',
  close:'<path d="m6 6 12 12 M18 6 6 18"/>',
  'arrow-up':'<path d="M12 20V4 M6 10l6-6 6 6"/>',
  'arrow-down':'<path d="M12 4v16 M6 14l6 6 6-6"/>',
  'back-1s':'<path d="M11 6l-6 6 6 6V6Z M19 6l-6 6 6 6V6Z"/>',
  'frame-back':'<path d="M7 6v12 M18 6l-7 6 7 6V6Z"/>',
  'frame-fwd':'<path d="M17 6v12 M6 6l7 6-7 6V6Z"/>',
  'fwd-1s':'<path d="M5 6l6 6-6 6V6Z M13 6l6 6-6 6V6Z"/>',
  'safe-frame':'<rect x="3" y="4" width="18" height="16" rx="1.5"/><rect x="7" y="7.5" width="10" height="9" rx="0.5" stroke-dasharray="2.5 2"/><path d="M3 4h0"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  popout:'<path d="M14 3h7v7 M10 14L21 3 M20 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5"/>',
  image:'<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="1.6"/><path d="m4 17 5-5 4 4 3-3 4 4"/>',
  'audio-clip':'<path d="M11 5 6 9H3v6h3l5 4V5Z M15.5 8.5a5 5 0 0 1 0 7 M18.8 5.8a9 9 0 0 1 0 12.4"/>',
  'music-file':'<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  subtitles:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 11h10 M7 15h6"/>',
  'locate-start':'<path d="M5 4v16 M19 12H9 M13 8l-4 4 4 4"/>',
  'folder-open':'<path d="M3 7V5h6l2 2h9v3 M3 9h18l-2 10H5L3 9Z"/>',
  'shift-text-down':'<path d="M4 6h9 M4 10h6 M17 5v14 M13.5 15.5 17 19l3.5-3.5"/>',
  'shift-text-up':'<path d="M4 14h9 M4 18h6 M17 19V5 M13.5 8.5 17 5l3.5 3.5"/>',
  paste:'<path d="M9 3h6v3H9z M9 4.5H6A1.5 1.5 0 0 0 4.5 6v13.5A1.5 1.5 0 0 0 6 21h12a1.5 1.5 0 0 0 1.5-1.5V6A1.5 1.5 0 0 0 18 4.5h-3 M8 12h8 M8 16h5"/>',
  'merge-up':'<path d="M5 5h14 M12 20V9 M8 13l4-4 4 4"/>',
  'merge-down':'<path d="M5 19h14 M12 4v11 M8 11l4 4 4-4"/>',
  'swap-up':'<path d="M8 19V6 M4.5 9.5 8 6l3.5 3.5 M16 5v13 M12.5 14.5 16 18l3.5-3.5"/>',
  'swap-down':'<path d="M8 5v13 M4.5 14.5 8 18l3.5-3.5 M16 19V6 M12.5 9.5 16 6l3.5 3.5"/>',
  'swap-text':'<path d="M4 8h15 M15 4l4 4-4 4 M20 16H5 M9 12l-4 4 4 4"/>',
  palette:'<path d="M12 3a9 9 0 0 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h4a5 5 0 0 0 5-5c0-2.5-3.8-4-9-4Z"/><circle cx="7.5" cy="10.5" r="1"/><circle cx="10.5" cy="7.5" r="1"/><circle cx="15" cy="7.5" r="1"/>',
  'paste-style':'<path d="m19 3-8.5 8.5a3 3 0 0 0-.8 1.6L9 16l2.9-.7a3 3 0 0 0 1.6-.8L22 6l-3-3Z M5 15c-1.7 0-3 1.3-3 3 0 1.3-.6 2-1.5 2.5 1.1.7 2.4 1 3.5 1 2.2 0 4-1.6 4-3.5 0-1.7-1.3-3-3-3Z"/>',
  'move-track':'<path d="M4 7h8 M4 17h16 M14 4l4 3-4 3 M18 7H9"/>',
  'note-plus':'<path d="M5 3h11l3 3v15l-7-3.5L5 21V3Z M9 10h6 M12 7v6"/>',
  'select-above':'<path d="M10 6h10 M10 11.5h10 M10 17h6 M5 19V5 M2.5 7.5 5 5l2.5 2.5"/>',
  'select-below':'<path d="M10 7h6 M10 12.5h10 M10 18h10 M5 5v14 M2.5 16.5 5 19l2.5-2.5"/>',
  'clock-off':'<path d="M12 7v4 M4.9 4.9a9 9 0 0 0 12.7 12.7 M9.2 3.5A9 9 0 0 1 20.5 14.8 M3 3l18 18"/>',
  'scene-split':'<rect x="2.5" y="6" width="6.5" height="12" rx="1"/><rect x="15" y="6" width="6.5" height="12" rx="1"/><path d="M12 3v4 M12 10v4 M12 17v4"/>',
  duration:'<circle cx="12" cy="10.5" r="5.5"/><path d="M12 7.5v3l2 1.5 M4 20h16 M6.5 18 4 20l2.5 2 M17.5 18 20 20l-2.5 2"/>',
  speed:'<path d="M4.5 17.5a9 9 0 1 1 15 0 M12 13l4.5-4.5"/><circle cx="12" cy="13" r="1.5"/>',
  freeze:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M10 9v6 M14 9v6 M7 4v2.5 M17 4v2.5"/>',
  play:'<path d="m8 5 11 7-11 7V5Z"/>',
  reset:'<path d="M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5"/>',
  transform:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m9 15 6-6 M11 9h4v4 M13 15H9v-4"/>',
  fade:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M4 18 20 6"/>',
  crossfade:'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 6 16 12 M4 18 20 6"/>',
  'layer-up':'<path d="M4 19h16 M4 15h16 M12 11.5V4 M8.5 7.5 12 4l3.5 3.5"/>',
  'layer-down':'<path d="M4 5h16 M4 9h16 M12 12.5V20 M8.5 16.5 12 20l3.5-3.5"/>',
  'swap-left':'<rect x="13" y="6" width="8" height="12" rx="1.5"/><path d="M10 12H3 M6.5 8.5 3 12l3.5 3.5"/>',
  'swap-right':'<rect x="3" y="6" width="8" height="12" rx="1.5"/><path d="M14 12h7 M17.5 8.5 21 12l-3.5 3.5"/>',
  ocr:'<path d="M4 8V5h3 M17 5h3v3 M20 16v3h-3 M7 19H4v-3 M9 9h6 M12 9v6"/>',
  'plus-circle':'<circle cx="12" cy="12" r="8.5"/><path d="M12 8v8 M8 12h8"/>',
  'minus-circle':'<circle cx="12" cy="12" r="8.5"/><path d="M8 12h8"/>',
  'audio-routing':'<circle cx="5" cy="7" r="2"/><circle cx="5" cy="17" r="2"/><circle cx="19" cy="12" r="2"/><path d="M7 7h4c2 0 3 5 6 5 M7 17h4c2 0 3-5 6-5"/>',
  'audio-balance':'<path d="M5 3v4m0 4v10M12 3v10m0 4v4M19 3v4m0 4v10M3 7h4v4H3zM10 13h4v4h-4zM17 7h4v4h-4z"/>',
  'detach-audio':'<path d="m10 7 2-2a4 4 0 0 1 6 6l-2 2M14 17l-2 2a4 4 0 0 1-6-6l2-2M3 3l18 18"/>',
  mic:'<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0 M12 18v3 M8 21h8"/>',
  volume:'<path d="M11 5 6 9H3v6h3l5 4V5Z M15.5 8.5a5 5 0 0 1 0 7"/>',
  'volume-off':'<path d="M11 5 6 9H3v6h3l5 4V5Z M16 9l5 6 M21 9l-5 6"/>',
  'wave-mix':'<path d="M3 12h2l2-6 3 12 3-9 2 6 2-3h4"/>',
  'wave-vocal':'<path d="M3 13h2l2-5 2.5 9 2.5-7 2 3h2 M18.5 4v4 M16.5 6h4"/>',
  'wave-channel':'<path d="M3 12h5l2-4 3 8 2-4h6"/>',
  'wave-zoom':'<path d="M3 12h3l2-5 3 10 2-5h2 M19 6v12 M16.5 8.5 19 6l2.5 2.5 M16.5 15.5 19 18l2.5-2.5"/>',
  'eye-off':'<path d="M3 3l18 18 M10.6 10.6a2 2 0 0 0 2.8 2.8 M9.9 5.1A10.4 10.4 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3.2 4.2 M6.2 6.2C3.7 8 2 12 2 12s4 7 10 7c1.6 0 3.1-.4 4.4-1.1"/>',
  'align-center-h':'<path d="M12 3v18 M5 9h14v6H5z"/>',
  'align-center-v':'<path d="M3 12h18 M9 5h6v14H9z"/>',
  edit:'<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z"/>',
  'check-square':'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8.5 12 2.5 2.5 5-5"/>',
  square:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 4h0"/>',
};

export const UI_ICON_NAMES = Object.freeze(Object.keys(paths));

export function uiIcon(name) {
  if (!Object.hasOwn(paths, name)) throw new Error(`Unknown UI icon: ${name}`);
  return `<svg class="ui-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name]}</svg>`;
}

export function menuIcon(name) {
  if (!Object.hasOwn(paths, name)) throw new Error(`Unknown menu icon: ${name}`);
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name]}</svg>`;
}

export function menuLabel(iconName, text) {
  return `${menuIcon(iconName)} ${text}`;
}

export function mountUIIcons(root = document) {
  for (const element of root.querySelectorAll('[data-ui-icon]')) {
    element.innerHTML = uiIcon(element.dataset.uiIcon);
  }
}
