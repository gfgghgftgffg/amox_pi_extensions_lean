---
name: task-router-native-configured
description: Task Router user-configured permissions
tools: '*'
disallowed_tools: subagent, Agent, SubagentWorkflow, workflow, workflow_control, get_subagent_result, steer_subagent, task_router, tool_search
extensions: true
skills: true
allowed_subagents: none
prompt_mode: replace
inherit_context: false
---

<!-- task-router-native-configured -->
Follow the role contract and bounded task in the incoming brief. Stay within the assigned tools and scope. Do not delegate.
