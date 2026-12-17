-- The agent runtime records a mention it won't take (someone who may not start requests, a channel it doesn't
-- serve, or the hourly cap) as 'refused'. See docs/agent-runtime.md.
alter table agent_collab_audit drop constraint if exists agent_collab_audit_action_check;
alter table agent_collab_audit add constraint agent_collab_audit_action_check
  check (action in ('started', 'refused', 'claimed', 'answered', 'posted', 'handed_off', 'approval_requested', 'completed', 'blocked', 'finished'));
