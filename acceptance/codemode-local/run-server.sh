#!/usr/bin/env bash
# Starts a pinned, ephemeral OpenAI-compatible provider. The caller owns and stops server.pid.
set -euo pipefail
umask 077
eval_dir=${STUDIO_EVAL_INFERENCE_DIR:-"${RUNNER_TEMP:-/tmp}/studio-eval-inference"}
mkdir -p "$eval_dir"
cd "$eval_dir"
tag=b13023
server_url="https://github.com/ggml-org/llama.cpp/releases/download/$tag/llama-$tag-bin-ubuntu-x64.tar.gz"
model_name=Qwen3-4B-Instruct-2507-Q4_K_M.gguf
model_url="https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/$model_name"
fetch_verified() {
  local url=$1 file=$2 size=$3 digest=$4
  if [[ ! -f "$file" ]]; then
    curl --fail --location --silent --show-error --retry 3 --output "$file.partial" "$url"
    [[ $(stat -c %s "$file.partial") == "$size" ]]
    printf '%s  %s\n' "$digest" "$file.partial" | sha256sum --check --status
    mv "$file.partial" "$file"
  else
    [[ $(stat -c %s "$file") == "$size" ]]
    printf '%s  %s\n' "$digest" "$file" | sha256sum --check --status
  fi
}
fetch_verified "$server_url" llama.tar.gz 23802273 f5bdd1bd1d7eec4619564063e03dbfb6ed454bc504bd6f93d1ba49d69504c648
fetch_verified "$model_url" model.gguf 2497281120 3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597
tar -xzf llama.tar.gz
"$eval_dir/llama-$tag/llama-server" --model "$eval_dir/model.gguf" --alias qwen3-4b-instruct-2507 \
  --host 127.0.0.1 --port 18472 --ctx-size 32768 --parallel 1 --threads "$(nproc)" \
  --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0 --batch-size 256 --ubatch-size 128 \
  --temp 0 --seed 1729 --jinja --no-webui --cache-ram 0 > "$eval_dir/server.log" 2>&1 < /dev/null &
server_pid=$!
echo "$server_pid" > server.pid
trap 'kill "$server_pid" 2>/dev/null || true' ERR
for ((i=0; i<120; i++)); do
  kill -0 "$server_pid" 2>/dev/null || { tail -40 server.log; exit 1; }
  if curl --noproxy '*' --fail --silent http://127.0.0.1:18472/health > /dev/null; then break; fi
  sleep 1
done
curl --noproxy '*' --fail --silent --show-error http://127.0.0.1:18472/health > health.json
cat > models.json <<'JSON'
{"providers":{"local-eval":{"baseUrl":"http://127.0.0.1:18472/v1","api":"openai-completions","apiKey":"local-only-placeholder","models":[{"id":"qwen3-4b-instruct-2507","name":"Qwen3 4B Instruct 2507 Q4_K_M","reasoning":false,"input":["text"],"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0},"contextWindow":32768,"maxTokens":4096,"compat":{"supportsDeveloperRole":false,"supportsStore":false,"supportsUsageInStreaming":true,"maxTokensField":"max_tokens"},"samplingParams":{"temperature":0,"seed":1729}}]}}}
JSON
cat > smoke-input.json <<'JSON'
{"model":"qwen3-4b-instruct-2507","messages":[{"role":"user","content":"Use the ping tool with tag orchard, and no other arguments."}],"tools":[{"type":"function","function":{"name":"ping","description":"Ping a named local test target","parameters":{"type":"object","properties":{"tag":{"type":"string"}},"required":["tag"],"additionalProperties":false}}}],"tool_choice":"auto","max_tokens":128,"temperature":0,"seed":1729}
JSON
curl --noproxy '*' --fail --silent --show-error --max-time 180 -H 'Content-Type: application/json' \
  --data-binary @smoke-input.json http://127.0.0.1:18472/v1/chat/completions > smoke-result.json
python3 - <<'PY'
import json
from pathlib import Path
response = json.loads(Path("smoke-result.json").read_text())
tool = response["choices"][0]["message"]["tool_calls"][0]["function"]
if tool["name"] != "ping" or json.loads(tool["arguments"]) != {"tag": "orchard"}:
    raise ValueError("The real inference response did not select the expected tool and argument")
usage = response["usage"]
if usage["prompt_tokens"] <= 0 or usage["completion_tokens"] <= 0:
    raise ValueError("Missing real provider token counts")
print("Inference smoke passed.", tool["name"], tool["arguments"], usage)
PY
