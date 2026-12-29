#!/usr/bin/env python3
"""Stop a proof loop with one open task and no remaining checkbox action.

This is an incomplete stop, not a determination that prose obligations are
inapplicable or that proof passed. Semantic reconciliation belongs to the plan
writer before task pickup.
"""
from _bootstrap import ensure_scripts_on_path

ensure_scripts_on_path()

import plan_status
from flow_control.decision import no, run, yes
from flow_control.story import check_story_has_durable_blocker


def check_open_task_without_checks():
    status = plan_status.get_plan_status(include_tasks=True)
    tasks = status.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("No readable structured tasks; proof outcome is unresolved")
    numbers = set()
    for task in tasks:
        number = task.get("number")
        if (not isinstance(number, int) or number <= 0 or number in numbers
                or task.get("status") not in {"__done__", "__to_do__", "__in_progress__"}):
            raise ValueError("Invalid task identity or status; proof outcome is unresolved")
        numbers.add(number)
        if any(type(task.get(key)) is not int or task[key] < 0 for key in
               ("subtasks_unchecked", "testing_unchecked")):
            raise ValueError("Missing task counts; proof outcome is unresolved")
    remaining = [task for task in tasks if task["status"] != "__done__"]
    if len(remaining) == 1:
        task = remaining[0]
        if task["subtasks_unchecked"] == 0 and task["testing_unchecked"] == 0:
            return yes("open_task_without_checks", task_number=task["number"])
    # This predicate is valid only after the reconciliation step has completed
    # the bounded repair and independent-work assessment required by story.py.
    durable = check_story_has_durable_blocker()
    if durable.answer == "yes":
        return durable
    return no("other_task_work_or_complete")


if __name__ == "__main__":
    raise SystemExit(run(__file__, check_open_task_without_checks))
