import { aws_logs as logs } from "aws-cdk-lib";

/** Memory for every API handler, in MB. */
export const SERVICE_MEMORY_MB = 512;

/** How long API handler logs are kept. */
export const LOG_RETENTION = logs.RetentionDays.ONE_MONTH;

/** Errors per 5 minutes before an API alarm fires. */
export const ERROR_ALARM_THRESHOLD = 5;

export interface StageConfig {
	/** Lower environments are cheaper and disposable. */
	production: boolean;
}

export const STAGES: Record<string, StageConfig> = {
	Dev: { production: false },
	Prod: { production: true },
};
