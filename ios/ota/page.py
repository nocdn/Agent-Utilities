"""Writes the install page and the manifest iOS installs from: page.py <build> <bytes> <ipa URL> <site> <out> [notes…]"""
import datetime
import html
import json
import os
import plistlib
import sys
import urllib.parse

TITLE, BUNDLE = "Agent Utilities", "bartoszbak.org.agent-utilities"
HISTORY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "history.json")

build, size, ipa, site, out, *notes = sys.argv[1:]
history = json.load(open(HISTORY)) if os.path.exists(HISTORY) else []
history.insert(0, {"build": build, "at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"), "notes": notes})
history = history[:15]
json.dump(history, open(HISTORY, "w"), indent=1, ensure_ascii=False)

with open(f"{out}/manifest.plist", "wb") as file:
    plistlib.dump({"items": [{
        "assets": [{"kind": "software-package", "url": ipa}],
        "metadata": {"bundle-identifier": BUNDLE, "bundle-version": build, "kind": "software", "title": TITLE},
    }]}, file)

# The build in the query keeps iOS from installing a manifest it cached earlier.
install = "itms-services://?action=download-manifest&url=" + urllib.parse.quote(f"{site}/manifest.plist?b={build}", safe="")


def when(entry):
    return datetime.datetime.fromisoformat(entry["at"]).strftime("%A %-d %B, %H:%M")


def listed(entry):
    return "<ul>" + "".join(f"<li>{html.escape(note)}</li>" for note in entry["notes"]) + "</ul>" if entry["notes"] else ""


latest = history[0]
changed = f"<h2>What changed</h2>{listed(latest)}" if latest["notes"] else ""
earlier = "".join(f"""<li><span class="when" data-at="{e['at']}">{when(e)}</span>{listed(e)}</li>""" for e in history[1:])
earlier = f'<h2>Earlier</h2><ol class="earlier">{earlier}</ol>' if earlier else ""

open(f"{out}/index.html", "w").write(f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>{TITLE}</title>
<style>
  :root {{ --bg:#fff; --fg:#111; --dim:#6e6e73; --line:rgba(0,0,0,.08); --accent:#5856d6; --button:#111; --buttonfg:#fff; }}
  @media (prefers-color-scheme: dark) {{ :root {{ --bg:#191919; --fg:#f2f2f2; --dim:#9a9aa0; --line:rgba(255,255,255,.1);
    --accent:#7d7aff; --button:#f2f2f2; --buttonfg:#111; }} }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; background:var(--bg); color:var(--fg); font:17px/1.4 -apple-system, system-ui, sans-serif;
    padding:max(28px, env(safe-area-inset-top)) 22px 40px; max-width:560px; margin-inline:auto; }}
  h1 {{ font-size:34px; letter-spacing:-.03em; margin:0 0 4px; }}
  .updated {{ color:var(--dim); margin:0 0 26px; }}
  .updated b {{ color:var(--fg); font-weight:600; }}
  a.install {{ display:block; text-align:center; background:var(--button); color:var(--buttonfg); text-decoration:none;
    font-weight:600; font-size:18px; padding:16px; border-radius:16px; }}
  a.install:active {{ opacity:.7; }}
  .meta {{ color:var(--dim); font-size:14px; text-align:center; margin:10px 0 30px; }}
  h2 {{ font-size:15px; text-transform:uppercase; letter-spacing:.04em; color:var(--dim); margin:28px 0 8px; }}
  ul {{ margin:6px 0 0; padding-left:20px; }}
  li {{ margin:4px 0; }}
  ol.earlier {{ list-style:none; padding:0; margin:0; }}
  ol.earlier > li {{ border-top:1px solid var(--line); padding:12px 0; }}
  .when {{ font-weight:600; }}
  .ago {{ color:var(--dim); font-weight:400; }}
  .dot {{ display:inline-block; width:9px; height:9px; border-radius:50%; background:var(--accent); margin-right:8px; }}
</style>
</head>
<body>
<h1>{TITLE}</h1>
<p class="updated"><span class="dot"></span>Last updated <b data-at="{latest['at']}">{when(latest)}</b></p>
<a class="install" href="{install}">Install</a>
<p class="meta">Build {build} · {int(size) / 1e6:.0f} MB · open in Safari on the iPhone</p>
{changed}
{earlier}
<script>
  // How long ago, beside each time, kept current while the page is open.
  function ago(iso) {{
    const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
    if (s < 60) return "just now";
    const m = Math.round(s / 60); if (m < 60) return m + (m == 1 ? " minute ago" : " minutes ago");
    const h = Math.round(m / 60); if (h < 48) return h + (h == 1 ? " hour ago" : " hours ago");
    return Math.round(h / 24) + " days ago";
  }}
  function refresh() {{
    document.querySelectorAll("[data-at]").forEach(el => {{
      let tag = el.querySelector(".ago");
      if (!tag) {{ tag = document.createElement("span"); tag.className = "ago"; el.appendChild(tag); }}
      tag.textContent = " · " + ago(el.dataset.at);
    }});
  }}
  refresh(); setInterval(refresh, 30000);
</script>
</body>
</html>
""")
