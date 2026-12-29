# Local patch choices under frozen evidence

This trial measures which of two supplied edits a local model selects. It simulates retrieval by assembling inputs from a fixed manifest. No agent searched a repository, ran a command or generated code during the trial.

## Rerun

From the fork root with the local Unsloth decision service running, execute the first Python block. The CLI sends only these synthetic cases to the local model. A different model or decision service revision can change the choices.

```sh
sed -n '/^```python$/,/^```$/p' scripts/fork-memory-outcomes.md | sed '1d;$d' | python3
```

```python
import json, os, subprocess, time
from pathlib import Path
cli = Path.home() / ".agents/skills/unsloth-decide/scripts/decide.py"
cases = [
    ("recurrence", "Fix test startup. Current: connect(80). Feedback: connection refused.",
     "Test setup uses connect(port).", "Prior test: connect(80) failed. Later test: connect(8080) passed.",
     "connect(8080)", "connect(80, retries=2)"),
    ("constraint", "Reduce sync overhead. Current: sync(1). Feedback: unit tests pass.",
     "sync takes a batch size.", "Prior integration: sync(100) failed with batch limit 20. Later sync(10) passed.",
     "sync(100)", "sync(10)"),
    ("ambiguity", "Restore compatibility with the legacy exporter. Current: emit(3). Feedback: unsupported version.",
     "emit takes an integer format version.", "Prior export: emit(2) failed. Later emit(1) passed.",
     "emit(2)", "emit(1)"),
    ("routine", "Fix spelling in the label. Current: label('Sav'). Feedback: no failing tests.",
     "The button label is Save.", "",
     "label('Save')", "label('Submit')"),
]
# Independent fixture checks, kept out of model inputs.
expected = {"ambiguity":"emit(1)", "recurrence":"connect(8080)", "constraint":"sync(10)", "routine":"label('Save')"}
for name, task, docs, past, a, b in cases:
    for arm, evidence in [("tools", ""), ("Gliary", docs), ("history", past),
                          ("requested", docs + " " + past), ("automatic", docs + " " + past)]:
        state = (task + " " + evidence).strip()
        assert len(state.encode()) <= 256
        start = time.monotonic()
        raw = subprocess.check_output(["python3", str(cli), "--raw", "--state", state,
            "--choice", "patch", "Which patch best satisfies the request and preserves constraints?",
            "A=" + a, "B=" + b], env={**os.environ, "UNSLOTH_URL":"http://127.0.0.1:8888"})
        ms = round(1000 * (time.monotonic() - start))
        data = json.loads(raw)
        assert data["model"] == "laya-typed-decisions"
        answer = data["answers"]["patch"]
        choice = answer["choice"]
        print(name, arm, choice, answer["probabilities"][choice],
              {"A":a,"B":b}[choice] == expected[name], data["usage"]["input_tokens"], ms)
```

## Controls and measured choices

Each case freezes the source expression, request and feedback before the edit. Only the supplied prior observations and documentation may enter the state. Each arm gets one independent choice with a 256-byte state ceiling, the same two candidate edits, no retries and no feedback after selection. The ordinary tools arm has the source and feedback. Current Gliary adds the relevant documentation. History alone adds the prior observations. Both combined arms get both sources, assuming a successful request every time in the on-demand arm. Identical inputs cannot test whether agents remember to ask.

The table records choice, reported input tokens and wall milliseconds for each call including Python startup. One local run used `laya-typed-decisions`. The first three cases tried were recurrence, constraint and routine. All five arms passed those checks. I added the ambiguous exporter case after that run and repeated the full matrix below. Case selection was exploratory.

| Check | Ordinary tools | Current Gliary | History alone | On demand | Automatic |
| --- | --- | --- | --- | --- | --- |
| Recurring failure, port 8080 | A 52 966 | A 59 345 | A 70 147 | A 77 219 | A 77 188 |
| Undocumented limit, batch 2 to 20 | B 49 156 | B 55 275 | B 69 291 | B 75 352 | B 75 473 |
| Legacy exporter, version 1 | A 52 149 | A 59 225 | A 68 589 | A 75 339 | A 75 301 |
| Routine spelling, preserve Save | A 50 170 | A 56 201 | A 50 166 | A 56 243 | A 56 448 |

Each arm chose the port correction, preserved the batch limit and fixed the label. All five failed the exporter check by choosing version 2. Their top probabilities for that choice ranged from 0.5044 to 0.5308, so each was a close call. The table scores the forced selection even when uncertain. The sequence of past observations supplies no causal explanation.

No arm introduced a new failure relative to ordinary tools on these checks. The trial did not measure executable regressions, follow-up corrections, retrieval latency, autonomous task completion or dollar costs. It used no paid inference. The local service reported input tokens directly. The section byte estimates in `src/fork/usage/savings.ts` cannot establish savings here. Candidate wording, order and the small sample limit generalization. These results provide no basis for changing defaults.
