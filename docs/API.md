# API and MCP server

Lets programs on the same computer use SmartCOM: scripts, monitoring, and AI assistants
that speak the Model Context Protocol (MCP). It is off until you turn it on under
**Settings, API and AI**, and works while SmartCOM is open.

## Access

It listens on `127.0.0.1` only, port 7420 by default, and every request needs a token:

```
Authorization: Bearer sc_...
```

A token is shown once, when it is made. SmartCOM keeps only a hash of it. Requests from
web pages are refused.

Each token has:

- **Permissions**, listed below. A new token can only look.
- **Servers**: every server, or chosen servers and groups. Others do not exist as far as
  the token can tell.
- **Tasks** it may run, and **commands** it may run without asking.
- An optional end date.

### What asks a person

A dialog in SmartCOM asks, and waits three minutes, before:

- any command that is not one of the token's approved commands, letter for letter;
- any command at all on a production server;
- any service action;
- any change to connections or groups.

Closing the dialog, or letting it run out, means no. While SmartCOM is locked nobody can
agree, so these are refused. Tasks chosen for a token run without asking, since choosing
them is the approval; they skip production servers unless the task itself allows them. If
another task is set to run after a chosen one, it runs too, on its own servers.

Every request is in the audit log with the token's name. Recognisable secrets are hidden
in answers and in the log. That works on patterns, so do not rely on it for logs that
hold secrets in unusual forms.

## Requests

Answers are `{"data": ...}` or `{"error": "..."}`. A server is given by name or id. `POST`
bodies are JSON, and unknown fields are refused. The MCP tools take the same values.

| MCP tool | Request | Permission |
| --- | --- | --- |
| `list_servers` | `GET /v1/servers?query=` | `servers:read` |
| `get_server` | `GET /v1/servers/:server` | `servers:read` |
| `connection_status` | `GET /v1/connections` | `servers:read` |
| `get_health` | `GET /v1/servers/:server/health?hours=` | `health:read` |
| `check_health_now` | `POST /v1/servers/:server/health/check` | `health:read` |
| `list_alerts` | `GET /v1/alerts?include_resolved=` | `alerts:read` |
| `list_services` | `GET /v1/servers/:server/services` | `services:read` |
| `read_log` | `GET /v1/servers/:server/log?service=&lines=` | `logs:read` |
| `list_tasks` | `GET /v1/tasks` | `automation:read` |
| `list_runs` | `GET /v1/runs?limit=` | `automation:read` |
| `get_run` | `GET /v1/runs/:run` | `automation:read` |
| `run_task` | `POST /v1/tasks/:task/run` `{dry_run, variables}` | `automation:run` |
| `list_approved_commands` | `GET /v1/commands` | `commands:run` |
| `run_command` | `POST /v1/commands/run` `{servers, command, timeout_seconds}` | `commands:run` |
| `control_service` | `POST /v1/servers/:server/services/:service/:action` | `services:control` |
| `save_connection` | `POST /v1/connections` | `connections:write` |
| `create_group` | `POST /v1/groups` `{name, parent}` | `connections:write` |

`run_task` and `run_command` return `{"runId": "..."}` at once. Follow it with `get_run`
until `status` is no longer `running`. `:action` is `start`, `stop`, `restart` or `reload`.
Passwords and keys can be neither read nor set.

```bash
curl -H "Authorization: Bearer $SMARTCOM_TOKEN" http://127.0.0.1:7420/v1/servers?query=production

curl -H "Authorization: Bearer $SMARTCOM_TOKEN" -d '{"servers":["web-1"],"command":"uptime"}' \
  http://127.0.0.1:7420/v1/commands/run
```

| Status | Meaning |
| --- | --- |
| 400 | Something in the request is wrong |
| 401 | No valid token |
| 403 | The token may not do this, or the person declined |
| 404 | Not there, or not visible to this token |
| 409 | Unclear or not possible now, such as two servers with one name |
| 423 | SmartCOM is locked |
| 429 | Too many requests: 240 a minute for each token |
| 502 | The server or connection failed |

## AI assistants

The MCP endpoint is `http://127.0.0.1:7420/mcp` (Streamable HTTP). Making a token shows
settings to paste into an assistant:

```json
{
  "mcpServers": {
    "smartcom": {
      "type": "http",
      "url": "http://127.0.0.1:7420/mcp",
      "headers": { "Authorization": "Bearer sc_..." }
    }
  }
}
```

An assistant sees only the tools its token allows. Logs and command output come from
servers and can contain text written to mislead an assistant, so give it the least it
needs, and read what a dialog says before agreeing.

This is separate from the AI panel inside SmartCOM, which can only suggest commands.

## Prometheus

`GET /metrics` needs `metrics:read` and covers the watched servers:

```yaml
scrape_configs:
  - job_name: smartcom
    authorization:
      credentials_file: /path/to/token
    static_configs:
      - targets: ['127.0.0.1:7420']
```

Prometheus, or an agent that forwards to it, has to run on this computer. Measurements
include `smartcom_up`, `smartcom_state`, `smartcom_stale`, `smartcom_cpu_percent`,
`smartcom_memory_percent`, `smartcom_disk_used_bytes`, `smartcom_disk_size_bytes`,
`smartcom_load1`, `smartcom_latency_seconds`, `smartcom_failed_services` and
`smartcom_alert`. When checks stop arriving, measurements are left out and
`smartcom_stale` is 1.
