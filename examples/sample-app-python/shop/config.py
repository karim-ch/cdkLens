from dataclasses import dataclass

from aws_cdk import aws_logs as logs

# Memory for every API handler, in MB.
SERVICE_MEMORY_MB = 512

# How long API handler logs are kept.
LOG_RETENTION = logs.RetentionDays.ONE_MONTH

# Errors per 5 minutes before an API alarm fires.
ERROR_ALARM_THRESHOLD = 5


@dataclass
class StageConfig:
    # Lower environments are cheaper and disposable.
    production: bool


STAGES = {
    "Dev": StageConfig(production=False),
    "Prod": StageConfig(production=True),
}
