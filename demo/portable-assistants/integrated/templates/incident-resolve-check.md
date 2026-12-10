---
{ "kind": "prompt", "name": "incident-resolve-check", "description": "What the ops assistant is asked once PagerDuty resolves the incident: confirm from CloudWatch, not from PagerDuty, that the service recovered", "language": "en", "fields": {} }
---
# prompt
PagerDuty has resolved this incident. Confirm it from CloudWatch yourself rather than from PagerDuty: read the alarm this conversation watches and the service's own metrics, then tell the room plainly whether the service has recovered and since when, or what still looks wrong and what to check next. Keep it to a few sentences.
