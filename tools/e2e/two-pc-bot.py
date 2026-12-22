"""Бот для two-pc.mjs: настоящие обработчики /api/ext-sync и /api/yq-sync из tg-saver-bot-cloud
на 127.0.0.1, база — временная, Telegram и GitHub не трогаются.
  python two-pc-bot.py <папка бота> <порт>"""
import os
import sys
import tempfile

root, port = os.path.abspath(sys.argv[1]), int(sys.argv[2])
sys.path.insert(0, root)
tmp = tempfile.mkdtemp(prefix="ytcs-bot-")
os.environ["DB_PATH"] = os.path.join(tmp, "smoke.db")
os.chdir(tmp)

import bot  # noqa: E402
import database as db  # noqa: E402
from aiohttp import web  # noqa: E402

db.use_db_path(os.path.join(tmp, "a.db"))
db.init_db()
bot.EXT_SECRET = "test-secret-not-real"
bot.OWNER_ID = "4242"
bot._activate_user = lambda uid: db.use_db_path(os.path.join(tmp, "a.db"))
bot._yq_backup_soon = lambda: None

async def options(_request):  # как handler_options в bot.py
    return web.Response(status=204, headers={
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Sec-Token",
    })


app = web.Application()
for path in ("/api/ext-sync", "/api/yq-sync"):
    app.router.add_options(path, options)
app.router.add_post("/api/ext-sync", bot.handler_api_ext_sync)
app.router.add_post("/api/yq-sync", bot.handler_api_yq_sync)
web.run_app(app, host="127.0.0.1", port=port, print=lambda *_: print("READY", flush=True))
