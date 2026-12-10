import json
src=open('index.src.html').read()
data=json.load(open('data.json'))
open('index.html','w').write(src.replace('/*__DATA__*/', json.dumps(data,separators=(',',':'))))
print('built', len(src))
