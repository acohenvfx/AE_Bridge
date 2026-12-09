"""AEBridge helper — FastAPI app.

Standalone product; own helper on its own port (config.HELPER_PORT, default
8010), independent of Elemental Bender's 8000 helper. No ElementalEngine.
"""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .config import DEV_ORIGINS, HELPER_VERSION, settings

# Hostnames (port ignored) the helper answers to. The panel manifest loads
# http://localhost:8010/app and allows 127.0.0.1:8010; dev Nuxt calls either.
ALLOWED_HOSTS = ("localhost", "127.0.0.1")
from .integrations import ae
from .routers import aebridge, feedback, licensing, ui, ui_proxy, version
from .routers.ui import DIST_HTML
from .watcher import watcher


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.roots.ensure()
    settings.ae_version = ae.detect_ae_version()
    watcher.start()  # watch for AE renders coming back
    try:
        yield
    finally:
        watcher.stop()


app = FastAPI(title="AEBridge Helper", version=HELPER_VERSION, lifespan=lifespan)

# DNS-rebinding guard. Binding to 127.0.0.1 stops other machines, but not a web
# page in a local browser whose own hostname has been re-pointed at 127.0.0.1:
# that page is "same-origin" with itself, can fetch /v1/session for a cookie,
# and could then drive every /v1 route. Such requests carry the attacker's
# hostname in Host, so only answer requests addressed to loopback names.
# Added last so it runs first (Starlette wraps middleware outside-in).
app.add_middleware(TrustedHostMiddleware, allowed_hosts=list(ALLOWED_HOSTS))

# In release the panel is served BY the helper (same-origin, no CORS needed).
# In dev the Nuxt panel runs on :3010 and calls the helper cross-origin, so
# allow the dev origins explicitly.
app.add_middleware(
    CORSMiddleware,
    allow_origins=DEV_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
    allow_credentials=True,
)

# API routers first so /v1, /app, /healthz always win over the static mount.
app.include_router(version.router)
app.include_router(licensing.router)
app.include_router(licensing.page_router)
app.include_router(aebridge.router)
app.include_router(feedback.router)
# Local UI and hosted-UI proxy are mutually exclusive: the proxy is a catch-all
# and would otherwise shadow (or be shadowed by) the local /app route. With
# AEBRIDGE_UI_ORIGIN unset this is exactly the old behaviour.
if not ui_proxy.UI_ORIGIN:
    app.include_router(ui.router)


@app.get("/healthz")
def healthz() -> dict:
    return {"ok": True, "ae": settings.ae_version}


# Serve the generated Nuxt export (assets like /_nuxt/*, "/") if it exists.
# Mounted LAST — lowest routing priority — per the EB secure-runtime pattern.
# Skipped when proxying: the hosted origin serves its own assets.
#
# /healthz MUST be declared above this. Starlette matches routes in
# registration order and a Mount at "/" matches everything, so a /healthz
# defined after the mount is unreachable — it 404s. That only happens once
# dist/html exists, i.e. in a release install and never in dev, so it survived
# until the first frozen build was actually run. The installer polls /healthz
# to confirm the helper started, and would have warned on every success.
if not ui_proxy.UI_ORIGIN and DIST_HTML.is_dir():
    app.mount("/", StaticFiles(directory=str(DIST_HTML), html=True), name="ui")


# The hosted-UI proxy is a catch-all, so it must be registered after every real
# route — including /healthz above — or it would swallow them. It also refuses
# the API namespaces itself (see is_local_only), belt and braces.
if ui_proxy.UI_ORIGIN:
    app.include_router(ui_proxy.router)


def main() -> None:
    import uvicorn

    from .config import HELPER_HOST, HELPER_PORT

    uvicorn.run(app, host=HELPER_HOST, port=HELPER_PORT)


if __name__ == "__main__":
    main()
