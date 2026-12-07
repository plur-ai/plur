# @plur-ai/plur

Persistent memory for AI agents. One package with two commands:

- `plur`: the command line, the editor hooks and `plur init`
- `plur-mcp`: the MCP server (`plur mcp` starts the same server)

```
npm install -g @plur-ai/plur
plur init
```

`plur init` sets up the editors it finds and installs the embedding library
into `~/.plur/embedder`. Without that library PLUR works with keyword search;
`--no-embedder` skips it. `plur uninstall` takes everything back out.

## Coming from `@plur-ai/cli` and `@plur-ai/mcp`

Both still work in 0.25: they are now small packages that run this one. To
switch, remove them first, because npm does not let two packages own the
`plur` command:

```
npm uninstall -g @plur-ai/cli @plur-ai/mcp
npm install -g @plur-ai/plur
plur init
```

If `plur` is missing afterwards (they were removed after a forced install), run
`npm install -g @plur-ai/plur` again.

Docs: https://plur.ai · https://github.com/plur-ai/plur
