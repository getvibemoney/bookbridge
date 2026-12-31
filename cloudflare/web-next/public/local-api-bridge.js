// Plain classic script injected into .assets/reader/index.html by build-assets.mjs.
// Routes /api/* requests inside the reader iframe to the parent LocalOpfsAdapter
// when running in Local-First mode (zero server round-trips, works 100% offline).
(function () {
  var origFetch = window.fetch.bind(window);

  function getLocalFetch() {
    try {
      if (window.parent && window.parent !== window && typeof window.parent.__BOOKBRIDGE_LOCAL_FETCH__ === "function") {
        return window.parent.__BOOKBRIDGE_LOCAL_FETCH__;
      }
    } catch (_err) {
      return null;
    }
    return null;
  }

  window.fetch = function (input, init) {
    var localFetch = getLocalFetch();
    try {
      var rawUrl = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      var resolved = new URL(rawUrl, window.location.origin);
      if (resolved.origin === window.location.origin && resolved.pathname.indexOf("/api/") === 0) {
        var reqInit = init;
        if (input instanceof Request && !reqInit) {
          reqInit = {
            method: input.method,
            headers: input.headers,
            credentials: input.credentials,
            signal: input.signal,
          };
          if (input.method !== "GET" && input.method !== "HEAD" && input.body !== null) {
            reqInit.body = input.body;
          }
        }
        if (!localFetch) {
          var marks = window.parent.__BOOKBRIDGE_MARKS__;
          if (!marks || !marks.accepts(resolved.pathname)) {
            return origFetch(input, init);
          }
          return new Request(input, init).text().then(function (raw) {
            return marks.request(resolved.pathname + resolved.search, raw ? JSON.parse(raw) : undefined);
          }).then(function (data) {
            return Response.json(data);
          });
        }
        return Promise.resolve(localFetch(resolved.pathname + resolved.search, reqInit)).then(function (resp) {
          var isHead = Boolean(reqInit && String(reqInit.method || "").toUpperCase() === "HEAD");
          if (resp.status === 204 || resp.status === 205 || resp.status === 304 || isHead) {
            return new Response(null, {
              status: resp.status,
              statusText: resp.statusText,
              headers: resp.headers,
            });
          }
          var ct = (resp.headers.get("content-type") || "").toLowerCase();
          // PDF.js Range chunks & PDF payloads need iframe-realm ArrayBuffer/Uint8Array;
          // large EPUB/FB2/MOBI/CBZ files stay file-backed as Blob to avoid doubling RAM.
          if (resp.status === 206 || ct.indexOf("application/pdf") !== -1) {
            return resp.arrayBuffer().then(function (buf) {
              return new Response(buf, {
                status: resp.status,
                statusText: resp.statusText,
                headers: resp.headers,
              });
            });
          }
          return resp.blob().then(function (blob) {
            return new Response(blob, {
              status: resp.status,
              statusText: resp.statusText,
              headers: resp.headers,
            });
          });
        });
      }
    } catch (_err) {
      // Fall back to native fetch if URL resolution fails.
    }
    return origFetch(input, init);
  };

  // Intercept <a href="/api/..."> downloads (original book / annotations export) in Local mode.
  document.addEventListener(
    "click",
    function (event) {
      var localFetch = getLocalFetch();
      if (!localFetch) return;
      var target = event.target;
      var anchor = target && target.closest ? target.closest("a[href]") : null;
      if (!anchor) return;
      var href = anchor.getAttribute("href") || "";
      if (!href || href.charAt(0) === "#") return;
      var resolved;
      try {
        resolved = new URL(href, window.location.origin);
      } catch (_err) {
        return;
      }
      if (resolved.origin !== window.location.origin || resolved.pathname.indexOf("/api/") !== 0) {
        return;
      }
      event.preventDefault();
      Promise.resolve(localFetch(resolved.pathname + resolved.search, { method: "GET" }))
        .then(function (resp) {
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          return resp.blob().then(function (blob) {
            var disp = resp.headers.get("content-disposition") || "";
            var match = /filename="?([^";]+)"?/i.exec(disp);
            var filename = anchor.getAttribute("download") || (match ? decodeURIComponent(match[1]) : "bookbridge-export");
            var objUrl = URL.createObjectURL(blob);
            var tmp = document.createElement("a");
            tmp.href = objUrl;
            tmp.download = filename;
            tmp.style.display = "none";
            document.body.appendChild(tmp);
            tmp.click();
            setTimeout(function () {
              URL.revokeObjectURL(objUrl);
              tmp.remove();
            }, 1500);
          });
        })
        .catch(function (err) {
          console.error("Local export failed", err);
        });
    },
    true,
  );
})();
