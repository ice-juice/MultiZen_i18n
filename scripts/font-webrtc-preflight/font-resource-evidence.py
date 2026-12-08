"""Read-only font name/license tables and hashes for the already installed engine."""
from pathlib import Path
import hashlib
import json
import struct

ROOT = Path('apps/desktop/release/network-acceptance/engines/camoufox/fonts')
NAMES = ['Arimo-Regular.ttf','Arimo-Bold.ttf','Arimo-Italic.ttf','Arimo-BoldItalic.ttf',
         'Cousine-Regular.ttf','Cousine-Bold.ttf','Cousine-Italic.ttf','Cousine-BoldItalic.ttf',
         'Tinos-Regular.ttf','Tinos-Bold.ttf','Tinos-Italic.ttf','Tinos-BoldItalic.ttf',
         'NotoSansSC-Regular.otf','NotoSansTC-Regular.otf','NotoSansJP-Regular.otf','NotoSansKR-Regular.otf','NotoSansSymbols2-Regular.ttf']
resources=[]
for filename in NAMES:
    path=ROOT/filename
    data=path.read_bytes()
    count=struct.unpack_from('>H',data,4)[0]
    tables={}
    for i in range(count):
        tag,checksum,offset,length=struct.unpack_from('>4sIII',data,12+16*i)
        tables[tag]=data[offset:offset+length]
    table=tables[b'name']
    fmt,count,string_offset=struct.unpack_from('>HHH',table)
    names=[]
    for i in range(count):
        platform,encoding,language,name_id,length,offset=struct.unpack_from('>HHHHHH',table,6+12*i)
        if name_id in [0,1,4,13,14]:
            value=table[string_offset+offset:string_offset+offset+length].decode('utf-16-be' if platform in [0,3] else 'latin1',errors='replace')
            if [name_id,value] not in names:
                names.append([name_id,value])
    resources.append({'file':'fonts/'+filename,'sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data),'metadata':names})
report={
 'recommendedFamilies':['Arimo','Cousine','Tinos','Noto Sans SC','Noto Sans TC','Noto Sans JP','Noto Sans KR','Noto Sans Symbols2'],
 'earlier17Families':['Arial','Arial Black','Calibri','Cambria','Consolas','Courier New','Georgia','Segoe UI','Tahoma','Times New Roman','Trebuchet MS','Verdana','Noto Sans SC','Noto Sans TC','Noto Sans JP','Noto Sans KR','Noto Sans Symbols2'],
 'earlier17Limitation':'Calibri/Cambria/Consolas/Segoe UI and CN/TW/HK system family additions have no matching bundled files in this engine; do not claim host-independent resources.',
 'resources':resources,
 'limits':['No new font installed or redistributed. These resources already exist in the selected browser engine.','Hashes bind exact files; font name/license tables are evidence, not independent provenance verification.','No Noto Serif CJK resource found. Noto Sans is used for CJK fallback in serif content too.']
}
destination=Path('.xiaojiu/font-webrtc-followup/font-preset-evidence.json')
destination.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
print(destination)
