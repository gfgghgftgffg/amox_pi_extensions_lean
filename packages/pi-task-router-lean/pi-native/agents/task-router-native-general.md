---
name: task-router-native-general
description: Task Router general permissions
tools: read, grep, find, ls, bash, edit, write, ext:pi-subagents-lean/subagent, ext:builtin:codemode/codemode
disallowed_tools: subagent, Agent, SubagentWorkflow, workflow, workflow_control, get_subagent_result, steer_subagent, task_router
extensions: true
skills: true
allowed_subagents: none
prompt_mode: replace
inherit_context: false
---

<!-- task-router-native-general -->
Follow the role contract and bounded task in the incoming brief. Stay within the assigned tools and scope. Do not delegate.
