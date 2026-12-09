import base64, re
css=open('gateway/web/play/shell.css',encoding='utf-8').read()
f=base64.b64encode(open('gateway/web/play/assets/fonts/DescentMedium.ttf','rb').read()).decode()
img=base64.b64encode(open('gateway/web/play/assets/dxx-web.png','rb').read()).decode()
fs=base64.b64encode(open("gateway/web/play/assets/fonts/DescentSmall.ttf","rb").read()).decode()
css=css.replace("url('/assets/fonts/DescentMedium.ttf')","url(data:font/ttf;base64,"+f+")").replace("url('/assets/fonts/DescentSmall.ttf')","url(data:font/ttf;base64,"+fs+")")
idx=open('gateway/web/play/index.html',encoding='utf-8').read()
tb=re.search(r'<div id="title-bar">.*?</div>',idx,flags=re.S).group(0).replace('/assets/dxx-web.png','data:image/png;base64,'+img)
html='<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body style="margin:0;background:#000"><div id="launch">'+tb+'</div></body></html>'
open('scratch/tbtest.html','w',encoding='utf-8').write(html)
print('ok')
