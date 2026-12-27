# household-script-sentinel: a program's script, text in the binary
import sys, json
data = json.loads(sys.stdin.read())
print(json.dumps({"echo": data["input"]}, ensure_ascii=False))
