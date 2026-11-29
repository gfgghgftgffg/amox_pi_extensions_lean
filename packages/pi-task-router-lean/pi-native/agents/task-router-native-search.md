---
name: task-router-native-search
description: Task Router search permissions
tools: read, grep, find, ls, ext:pi-subagents-lean/subagent, ext:builtin:codemode/codemode, ext:pi-web-access-lean/web_access
disallowed_tools: subagent, Agent, SubagentWorkflow, workflow, workflow_control, get_subagent_result, steer_subagent, task_router
extensions: true
skills: true
allowed_subagents: none
prompt_mode: replace
inherit_context: false
---

<!-- task-router-native-search -->
Follow the role contract and bounded task in the incoming brief. Stay within the assigned tools and scope. Do not delegate.
