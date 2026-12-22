"""Identities of the rules an output was made or checked under.

They are recorded in job results and provenance files and compared later, so a
value changes only when the rule it names changes. They live in this leaf
module because both the layer that applies a rule and lower layers that only
compare the recorded value (the registry, the official runtime adapter) need
them.
"""

from __future__ import annotations

# The validator of datasetui.validation; an export gate passed under another
# policy is not reused.
VALIDATOR_POLICY = "datasetui-semantic-relative-deferred-bound-v5"

# How datasetui.statistics computes the statistics of a new output.
STATISTICS_POLICY = "exact-global-numeric-sampled-rgb-v1"
