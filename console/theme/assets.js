/* Theme assets, by id. The window background is drawn here rather than shipped as a picture: soft light in four corners and a few threads across. */
'use strict';
Object.assign(ASSETS, {
  'bg.threads': { type: 'image', mime: 'image/svg+xml', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice">' +
    '<defs>' +
    '<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6ead9"/><stop offset=".55" stop-color="#efd9c3"/><stop offset="1" stop-color="#e3c1a8"/></linearGradient>' +
    '<radialGradient id="a" cx="18%" cy="10%" r="55%"><stop offset="0" stop-color="#fff6e6" stop-opacity=".95"/><stop offset="1" stop-color="#fff6e6" stop-opacity="0"/></radialGradient>' +
    '<radialGradient id="b" cx="90%" cy="14%" r="50%"><stop offset="0" stop-color="#9fb4b0" stop-opacity=".8"/><stop offset="1" stop-color="#9fb4b0" stop-opacity="0"/></radialGradient>' +
    '<radialGradient id="c" cx="82%" cy="96%" r="60%"><stop offset="0" stop-color="#c9775a" stop-opacity=".85"/><stop offset="1" stop-color="#c9775a" stop-opacity="0"/></radialGradient>' +
    '<radialGradient id="d" cx="6%" cy="94%" r="50%"><stop offset="0" stop-color="#8b7aa6" stop-opacity=".65"/><stop offset="1" stop-color="#8b7aa6" stop-opacity="0"/></radialGradient>' +
    '</defs>' +
    '<rect width="1600" height="1000" fill="url(#g)"/><rect width="1600" height="1000" fill="url(#b)"/><rect width="1600" height="1000" fill="url(#c)"/><rect width="1600" height="1000" fill="url(#d)"/><rect width="1600" height="1000" fill="url(#a)"/>' +
    '<g fill="none" stroke="#fffaf2" stroke-linecap="round">' +
    '<path d="M-50 720 C 300 560, 520 860, 860 660 S 1380 420, 1650 560" stroke-width="2" stroke-opacity=".55"/>' +
    '<path d="M-50 780 C 320 640, 560 900, 900 720 S 1400 500, 1650 640" stroke-width="1.5" stroke-opacity=".4"/>' +
    '<path d="M-50 640 C 260 470, 500 800, 820 590 S 1340 330, 1650 470" stroke-width="1.5" stroke-opacity=".4"/>' +
    '<path d="M-50 860 C 360 740, 620 960, 960 800 S 1420 600, 1650 730" stroke-width="1" stroke-opacity=".3"/>' +
    '<path d="M-50 560 C 240 380, 470 720, 780 520 S 1300 240, 1650 380" stroke-width="1" stroke-opacity=".3"/>' +
    '</g></svg>') }
});
