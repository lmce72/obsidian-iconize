# AI icon assistant (2.16.0)

The AI assistant is optional. It is used only when the user runs the AI folder command or
presses the AI button in the icon picker. If no API URL, model or key is configured, no
network request is made.

## Privacy and storage

- Only the folder paths, the icon IDs offered as candidates, and the search description are
  sent to the endpoint entered in the settings. Note contents are never read.
- There is no telemetry, analytics or bundled third-party SDK.
- On Obsidian 1.11.4 and later, the API key is written to Obsidian's keychain through
  `app.secretStorage` / `SecretComponent`. The key is not written to `data.json`.
- Without secret storage, the settings show a warning and keep the key in device-local app
  storage (`app.saveLocalStorage`), never in `data.json`. The first read on an app with a
  keychain migrates that local key into the keychain and removes the local plaintext.
- The keychain and local storage are app-wide, not vault-wide, so the entry ID and local key
  include a slug and a hash of the vault name. Two vaults do not overwrite each other's key.
- Both stores are per device. A synced `data.json` carries no key material at all, so another
  device must enter/link the key once; until then the AI features report that they are not
  configured.
- Key errors are redacted: the key is removed from any response snippet included in an error.
- Early 2.16.0 development builds stored `aiApiKey`/`aiSecretId` in the config. On load the
  plugin deletes those fields and their `configItemVersions` entries, so no plaintext or
  stale entry ID is rewritten into the synced file.

## One URL, automatic protocol

There is deliberately no protocol dropdown. A gateway may implement only one of the two
wire formats, and a wrong choice would look like a broken key.

1. The client keeps a full endpoint (`/chat/completions` or `/messages`) as given.
2. A base URL ending in `/v1` gets the protocol's final segment. Any other base URL gets
   `/v1/...`.
3. When the protocol is not implied by the URL, hints in the URL decide the first attempt:
   `anthropic` starts with Anthropic, an ambiguous URL starts with OpenAI (most compatible
   gateways use that shape).
4. If the first attempt fails for a reason that the other protocol could fix (404/405/400,
   or an auth failure that may actually be a missing route), the other protocol is tried once.
   Rate limits and timeouts are not retried. Both failures are reported together, with the
   first HTTP status.
5. The first protocol that succeeds is cached in memory for the same URL + model. Changing
   the model or URL probes again. Only the protocol name is cached, never the key.

The connection test uses the same path, so a successful test proves the saved URL, model and
key combination before running a larger request.

## Feature 1: folder icons

Command: **AI 自动设置文件夹图标 / AI-assign folder icons**.

The catalog is built from the current icon packs. For each target folder, the folder's last
path segment is searched locally (up to eight hits); name matches get at most 40% of the
slots. The rest is filled round-robin across packs, one icon per family per round, so a
multi-pack vault does not send only the first pack's icons. The default limit is 1500 IDs
and the settings allow 200–2500. Existing folder icon assignments are sent as style
examples, capped at 80; they are reference only and do not become targets unless the "all
folders" scope is chosen.

Pass 1 asks for the single most probable icon per folder and explicitly allows `null` when
nothing fits. Pass 2 visits only the unresolved folders and requires the closest available
icon from the same catalog. A folder that is still unresolved is written to the deferred
queue (`settings.aiDeferredFolders`), which is shown in the settings and can be processed on
its own. Every row can also be resolved with the normal icon picker; doing so removes it from
the queue.

The preview marks second-pass suggestions as **closest**. Rows for folders that already had
an icon are unchecked by default in the "all folders" scope, so a run does not silently
replace existing choices. Existing **emoji** assignments count as icons too, so they are not
in the "missing" scope. Applying runs one batch save, keeps a folder's per-icon color
override when its icon changes, does not add every suggestion to "recently used", and
refreshes the affected explorer rows.

## Feature 2: semantic icon search

The picker's sparkles button sends the current description to the model and asks for 6–12
English search keywords ordered by relevance. The client does **not** ask the model to return
icon IDs: a model can invent IDs, and local search already knows the real ones.

The direct query is searched first, then each keyword in order; results are deduplicated in
first-seen order, so the displayed list is already sorted high to low. The keyword results
use the existing cooperative search and the selected family filter. The search is also
available in inspect mode.

Automatic mode is off by default. When enabled, the picker waits one second after typing,
requires at least three characters, and skips a query that already failed so a broken key
does not spend one request per keystroke. The manual button is always available.

While a request runs, a strip under the search field shows a spinning Lucide `loader`, the
current status and a "停止 / Stop" button; the sparkles button no longer spins and also acts
as a stop shortcut. Both paths abort the request and restore the button when it ends.

## Model discovery and settings save

The model row has a "获取模型 / Fetch models" button. Candidate URLs are derived from the
entered address: a full `/chat/completions` or `/messages` endpoint has its last segment
replaced with `/models`; a `/v1` base gets `/v1/models`; a bare base tries `/v1/models` and
then `/models` (DeepSeek needs the latter). Both auth styles are tried in the same order as
chat, under one shared 20-second deadline. OpenAI `{data:[{id}]}` and Anthropic
`{data:[{id, display_name}]}` shapes are parsed, sorted and rendered in a select; choosing a
model writes the text field and saves. Manual entry always remains available.

Settings write into the live settings object on `input`, and also on `change` and `blur`; the
Test/Start actions commit the on-screen fields explicitly before reading them. A status line
shows Saving / Saved / Save failed, and "立即保存 / Save now" forces an immediate write. This
closes the failure mode where a model typed into the field but not blurred was read as empty
by the test button, and the model list removes the need to know the exact model name.

DeepSeek V4.1 returns a reasoning section before the answer and defaults to high-effort
thinking. Icon selection, keyword expansion and connectivity checks do not need it, so
OpenAI-format requests to a `deepseek` host send `"thinking": {"type": "disabled"}`; if a
compatible gateway rejects that field with HTTP 400, the request is retried once without it.
The connection test uses 64 tokens rather than 8 so any reasoning cannot consume the whole
budget; keyword expansion uses 1024 and folder assignment 4096 for the same reason.

Measured on the deployed plugin against `api.deepseek.com` with `deepseek-flash`:
connection test 913 ms, one-folder generation 604 ms (including catalog construction).

## Stopping AI requests

Every action that waits for an AI result has a Stop control:

- folder generation: a separate "停止 / Stop" button in the modal footer;
- picker keyword expansion: a stop bar under the search field with a spinning Lucide
  `loader` icon, status text and "停止 / Stop"; the sparkles button also stops while busy;
- model listing: Stop in the model row;
- connection test: Stop in the test row.

Stopping uses an `AbortController`. `requestUrl` cannot cancel an HTTP request, so Stop only
stops waiting and discards any late result; the server may finish the request in the
background. The picker restores the sparkles button and hides the bar; the folder modal keeps
the previous deferred queue untouched and re-enables Generate. Rebuilding the settings page
aborts its in-flight test and model-list requests.

The folder modal re-renders its empty state after stopping: a centered "已停止 / Stopped"
with "没有写入图标" and a "重新生成 / Generate again" button replaces the stale "正在生成
建议…" placeholder. While generating, the empty state shows a spinning loader instead.

## Settings

| Setting                                   | Meaning                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| API 链接 / API URL                        | Base URL or full endpoint for an OpenAI- or Anthropic-compatible service.                  |
| 模型 / Model                              | Exact model name, typed manually or filled from the fetched list; never guessed.           |
| 可用模型 / Available models               | Select from `GET /v1/models`, falling back to `/models`, after "获取模型 / Fetch models"; Stop cancels the listing. |
| API 密钥 / API key                        | Obsidian keychain on 1.11.4+; device-local app storage otherwise; never in `data.json`.    |
| 候选图标上限 / Catalog limit              | Icon IDs sent per folder run, 200–2500.                                                    |
| 搜索时自动语义扩展 / Auto semantic search | Run keyword expansion after typing stops; the manual button works either way.              |
| 立即保存 / Save now                       | Settings save on input; this forces a write and reports the result.                        |
| 连接测试 / Test connection                | One minimal request; fetches models if one is missing; Stop cancels it.                |
| 待处理文件夹 / Deferred folders           | Count and a shortcut into the deferred-only folder run.                                    |

## Verification

Unit tests cover endpoint normalization, both request/response shapes, automatic protocol
fallback and caching, JSON extraction, prompt construction, untrusted-output filtering,
chunking, the two-pass flow, keyword parsing, catalog ordering and secret resolution.

The runtime flow was checked in an isolated vault (`iconize-ai-testvault`, CDP port 9333)
against a local mock endpoint that returned 404 for the OpenAI path and answered on
`/v1/messages`:

- connection test: automatic fallback succeeded;
- folder run: 4 folders → 3 suggestions (two from the closest pass) and 1 deferred;
- apply: `data.json` received the folder records, the deferred queue kept only the
  unresolved folder;
- deferred-only run from the settings opened with the deferred scope and kept the folder;
- manual picker on a deferred row wrote the icon and cleared the queue;
- picker AI button and the one-second automatic mode both expanded a description into
  keywords and listed hearts/bookmarks/folders in keyword order;
- a keychain key (set through `app.secretStorage`) produced a successful connection while
  `data.json` contained neither `aiApiKey` nor `aiSecretId`; the key row showed the masked
  entry.

A real DeepSeek endpoint (`https://api.deepseek.com`, model list and chat) was then checked
from the deployed plugin:

- `/v1/models` returned `deepseek-flash` (DeepSeek-V4.1-Flash) and `deepseek-v4-pro`
  (DeepSeek-V4-Pro); the select showed both and choosing `deepseek-flash` updated the text
  field, memory and `iconize.json` with a Saving → Saved status;
- the initial 8-token connection test failed because reasoning used all tokens and content
  was empty; 64 tokens returned `ok` and the test passed;
- the picker AI expanded `a folder for machine learning experiments ` (trailing space kept)
  into 10 keywords and listed 100 local results;
- a one-folder real run returned `IcFolderAssets` with a reason, wrote no icon (preview only)
  and left the deferred queue empty;
- with `thinking: {"type":"disabled"}` the connection test completed in 913 ms and the
  one-folder run in 604 ms;
- the folder modal's Stop changed a running pass to "已停止 / Stopped", re-enabled Generate
  and left the queue untouched;
- the picker's stop bar showed a spinning `loader`, the status text and Stop; stopping hid it,
  restored the sparkles button and produced "AI 检索已停止";
- the settings Test row's Stop produced "已停止 / Stopped" and re-enabled Test. The model-list
  request is usually too fast to interrupt, but it has the same Stop control and abort path.

## Known limitations

- Model quality varies. The second pass is forced to choose something; the **closest** badge
  tells the user it is not an exact semantic match.
- Large catalogs cost tokens and latency. The limit is capped at 2500; lower it on slow or
  inexpensive endpoints.
- `requestUrl` cannot abort an in-flight request. Stop and timeout only stop waiting; the
  server may still finish and bill the request.
- An Anthropic-only base URL with no hint in the URL costs one failed OpenAI request before
  the fallback. A full endpoint or a URL containing `anthropic` avoids it.
- Without secret storage the key is stored in device-local app storage without encryption.
  It is never in `data.json`; upgrading Obsidian migrates it into the keychain on first read.
- No streaming, no per-folder instruction field, and no automatic retry of a failed
  automatic semantic query (the manual button can retry).
- The existing asynchronous folder-note mirroring still saves on the next configuration
  write; the folder's own icon is saved by the batch immediately.
