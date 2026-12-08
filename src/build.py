# Rebuilds the online page (packing_list_generator.html) from core.js + template.html.
# Usage: python build.py sample.json   (sample.json = stock shown before an upload)
import sys, pathlib
here = pathlib.Path(__file__).parent
t = (here / 'template.html').read_text(encoding='utf-8')
c = (here / 'core.js').read_text(encoding='utf-8')
s = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8').replace('<', '\\u003c') if len(sys.argv) > 1 else '{"heats":[],"excluded":[],"warnings":[],"file":""}'
(here / 'packing_list_generator.html').write_text(t.replace('/*CORE*/', c).replace('/*SAMPLE*/', s), encoding='utf-8')
print('written packing_list_generator.html')
