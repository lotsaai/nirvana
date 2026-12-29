# Questions and continuations

## Sub-features

- A question of the agent ends the job as `input_required`. If there are changes, they are published as a draft pull request.
- `question_list` shows the open question, and `comment_list` all the comments of the job.
- `question_reply` creates a job that continues the agent session on any matching worker with the same agent. It completes the draft, which becomes ready for review. Without a draft it starts at the base, and opens a pull request if it changes something.
- The next worker gets the whole transcript: every file that the first one had stored, to the byte.
- `reply_resume` creates another job from the same reply when the last one failed, was cancelled or was deleted.

## How to get to it (user POV)

`job_get` shows `input_required`. The admin reads the question with `question_list`, and answers with `question_reply` and the id of the job that asked. The answer has the id of the new job. If that job fails, call `reply_resume` with the `reply_id`.

## Driving it with SCRIPTED_AGENT

```sh
mise run verify layer3-continuation
```

The first agent ends with the question `asks`. The next worker gets the checkpoint, and its agent starts in mode `resume` with the reply, which `runsOf("job", execution)` shows. The scripted agent itself only checks that the session and the id of the question are there. That the rest is unchanged is checked by comparing the two checkpoints. The step `write_session_file` adds a further file to the transcript.

## Gotchas

- Several questions are one text: a blank line between them, options as `- `, and further lines of a question indented by two spaces.
- A question is answered once. A second reply is refused with `already_answered`.
- A continuation accepts only the agent that asked, whatever the first job accepted.
- The worker that asked can take the continuation too. Cut it off to have another one do it.
- `reply_resume` starts a new job. The one that failed stays `failed`.
- `reply_resume` is refused with `not_resumable` when the last continuation was completed.
