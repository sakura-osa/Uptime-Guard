#!/usr/bin/env python3
"""Align Events panel markup with Targets/Groups (no Apply, shared pager host)."""
from pathlib import Path

p = Path("web/src/admin.html")
text = p.read_text(encoding="utf-8")

# 1) Drop the Apply button from the filter bar.
old_apply = '''        <button type="button" id="ne-apply" class="btn btn-primary btn-sm">Apply</button>
'''
if old_apply in text:
    text = text.replace(old_apply, "", 1)
    print("removed ne-apply")
else:
    print("ne-apply already absent or markup differs")

# 2) Replace simple Previous/Next with Targets-style pager host.
old_pager = '''      <div class="flex justify-end gap-2 mt-3">
        <button type="button" id="ne-prev" class="btn btn-ghost btn-sm" disabled>Previous</button>
        <button type="button" id="ne-next" class="btn btn-ghost btn-sm" disabled>Next</button>
      </div>'''
new_pager = '      <div id="ne-pager" class="mt-3"></div>'
if old_pager in text:
    text = text.replace(old_pager, new_pager, 1)
    print("replaced prev/next with ne-pager")
elif 'id="ne-pager"' in text:
    print("ne-pager already present")
else:
    raise SystemExit("pager block not found — adjust the script to match your admin.html")

# 3) Header count: bare number (JS fills total), like Targets "N shown".
old_count = '<span id="ne-count">0 events</span>'
new_count = '<span id="ne-count">0</span>'
if old_count in text:
    text = text.replace(old_count, new_count, 1)
    print("normalized ne-count")

p.write_text(text, encoding="utf-8")
assert 'id="ne-pager"' in text
assert 'id="ne-apply"' not in text
print("admin.html Events panel updated")
