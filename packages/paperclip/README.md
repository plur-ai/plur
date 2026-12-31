# @plur-ai/paperclip

[PLUR](https://plur.ai) memory for [Paperclip](https://github.com/paperclipai/paperclip): what one of your agents learned in a task is there in the next one. Memories are plain files on the server that runs Paperclip. There is no account, no API key, and nothing is sent to PLUR.

## Install

Needs Paperclip 2026.1221.0 or later, hosted by you: Paperclip's own cloud does not install outside plugins.

```bash
paperclipai plugin install @plur-ai/paperclip
```

Then open **Plugins** in Paperclip, add **PLUR**, and choose which agents may use it. Do this once for each company. An agent without the connection has no memory tools.

## What an agent can do

Paperclip shows the names with a dash, such as `plur-recall`.

| Tool | What it does |
|------|--------------|
| `plur_recall` | Searches the memories of the company, the current project and the agent itself |
| `plur_learn` | Saves one fact, correction or decision for the `company` (default), the `project` or `only_me` |
| `plur_feedback` | Rates a memory, so that better ones come first |
| `plur_forget` | Removes a memory that is no longer true |

The connection also tells agents when to recall and what is worth saving. You can change that text in the connection's settings. Agents decide when to use the tools: nothing is recalled or saved behind their back.

## Who sees what

Each company, project and agent has a store of its own. Which ones a run can use comes from Paperclip, not from the agent, so an agent cannot ask for another company's, project's or agent's memories. Every agent with the connection can change or forget company memories, and those of the project it works in.

Recalled memories are marked as data, not instructions. A memory that looks like it holds a credential is refused.

## Where memories are

In `plur-memory`, beside the folder Paperclip installs plugins in: usually `~/.paperclip/plugins/plur-memory`. They stay there when you remove or update the plugin. To delete all memories of a company, delete its folder there. Your own `~/.plur` is not used.

Recall works by keywords in this version, not by meaning.
