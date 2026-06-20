# pi-agent-cli Usage

`pi-agent-cli` is a thin bash wrapper around the `Agent` tool that spawns a sub-agent in its own isolated session. Use it when you need to fan out work, explore, or plan in a fresh context that does not share state with the caller.

## Invocation

```
pi-agent-cli -t <type> "prompt"
cat <<'EOF' | pi-agent-cli -t <type>
prompt body
EOF
```

- `<type>` is one of `general-purpose`, `Explore`, `Plan`. Defaults to `general-purpose`.
- The sub-agent's final text goes to **stdout**.
- The sub-agent runs in the **caller project's working directory** (its own repository root), not in a shared workspace.
- The sub-agent runs on the model configured for agents, independent from the caller. It does **not** share conversation context and cannot continue a previous dialogue.

## Passing the prompt

- Prefer the `<<'EOF'` heredoc over stdin when the prompt contains quotes, non-ASCII text, or newlines. Quoted-EOF heredocs avoid shell-escaping mistakes and stay verbatim.
- State the full background, input file paths, and the exact output format inside the prompt on every call. Do not rely on any prior conversation. Use absolute or repository-relative paths.

## Output

- There is no schema or structured-output parameter. When you need a structured result, fix the expected format explicitly in the prompt and parse stdout yourself.
- For large artifacts, have the sub-agent write the result directly to a target file and return only the path on stdout; or redirect inside the call with `> /abs/path.md` and read the file afterwards. Avoid letting stdout grow unbounded.

## Concurrency

- To fan out in parallel, issue multiple `run_in_background` Bash calls, one `pi-agent-cli` each, then read each result as its completion notification arrives.

## Flags

- `--no-tool` runs the sub-agent with an empty tool list, i.e. a pure no-tools model call.
