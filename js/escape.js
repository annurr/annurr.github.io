// js/escape.js
// Shared output encoders.
//
// Rule of thumb:
//   esc()     -> text inside an HTML element:      <h3>${esc(t)}</h3>
//   escAttr() -> value inside a quoted attribute:  <img src="${escAttr(u)}">
//   safeUrl() -> src/href that must not be a script or data: URL
//
// Never interpolate database text into innerHTML without one of these.
(function () {
    'use strict';

    var MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

    function esc(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/[&<>"']/g, function (c) { return MAP[c]; });
    }

    function safeUrl(value) {
        var u = String(value === null || value === undefined ? '' : value).trim();
        if (u === '') return '';
        // Protocol-relative URLs are not used anywhere in this site.
        if (u.indexOf('//') === 0) return '';
        // If it has a scheme, it must be http(s). This blocks javascript:,
        // data:, vbscript:, blob:, file: while leaving relative paths alone.
        var m = /^([a-z][a-z0-9+.\-]*):/i.exec(u);
        if (m && !/^https?$/i.test(m[1])) return '';
        return u;
    }

    window.esc = esc;
    window.escAttr = esc;
    window.safeUrl = safeUrl;
})();
