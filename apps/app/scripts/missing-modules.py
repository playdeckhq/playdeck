"""Lists module ids that a client chunk asks for but no client chunk defines (the "module factory is not
available" fault). Usage: python3 scripts/missing-modules.py .next/static/chunks"""
import re, sys, glob, os
files = {f: open(f, encoding="utf-8", errors="replace").read() for f in glob.glob(os.path.join(sys.argv[1], "**/*.js"), recursive=True)}
defined, wanted = set(), {}
for f, t in files.items():
    # A module factory: `,<id>,<params>=>` or `,<id>,function`, and a hoisted module registering exports: `],<id>)`.
    defined.update(re.findall(r"[,\[](\d+),(?:\([\w,]*\)|\w+)=>", t))
    defined.update(re.findall(r"[,\[](\d+),function", t))
    defined.update(re.findall(r"\],(\d+)\)", t))
    for i in re.findall(r"\b\w\.[irA]\((\d+)\)", t):
        wanted.setdefault(i, set()).add(os.path.basename(f))
missing = {i: sorted(fs) for i, fs in wanted.items() if i not in defined}
print(f"{len(files)} chunks, {len(defined)} defined, {len(wanted)} asked for, {len(missing)} missing")
for i, fs in sorted(missing.items())[:20]:
    print(i, fs[:3])
