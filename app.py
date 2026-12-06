"""Optional Flask server for PythonAnywhere / Render web service.
Static hosts (Netlify, Vercel, GitHub Pages, Render Static) do NOT need this file."""
import os
from flask import Flask, send_from_directory, abort

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "public")
app = Flask(__name__, static_folder=None)


@app.route("/")
def index():
    return send_from_directory(BASE, "index.html", max_age=0)


@app.route("/<folder>/<path:filename>")
def assets(folder, filename):
    if folder not in {"css", "js", "assets"}:
        abort(404)
    # send_from_directory supports Range requests, so video seeking works
    return send_from_directory(os.path.join(BASE, folder), filename, max_age=3600)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8000)))
