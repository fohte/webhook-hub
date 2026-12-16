import {
  type EnvSource,
  EnvValidationError,
  optionalInt,
  optionalString,
  parseEnv,
  requireString,
} from '@fohte/service-kit/env'
import type { OctoStsConfig } from '@fohte/service-kit/octo-sts'
import { err, ok, type Result } from 'neverthrow'

import {
  type CiAlertRule,
  parseCiAlertRules,
} from '#sources/github/ci-alert-rules'
import { INFRA_SCOPE } from '#sources/mailpit/target'

export interface MailpitConfig {
  webhookUsername: string
  webhookPassword: string
  octoSts: OctoStsConfig
}

export interface Config {
  githubWebhookSecret: string
  sentryWebhookSecret: string
  grafanaWebhookSecret: string
  tqWebhookSecret: string
  grafanaUrl: string
  grafanaApiToken: string
  slackBotToken: string
  slackChannel: string
  slackActivityChannel: string
  tqApiUrl: string
  tqWebUrl: string
  port: number
  ciAlertRules: CiAlertRule[]
  octoSts: OctoStsConfig
  mailpit: MailpitConfig | undefined
}

export const loadConfig = (
  env: EnvSource = process.env,
): Result<Config, EnvValidationError> =>
  parseEnv({
    githubWebhookSecret: requireString(env, 'GITHUB_WEBHOOK_SECRET'),
    sentryWebhookSecret: requireString(env, 'SENTRY_WEBHOOK_SECRET'),
    grafanaWebhookSecret: requireString(env, 'GRAFANA_WEBHOOK_SECRET'),
    tqWebhookSecret: requireString(env, 'TQ_WEBHOOK_SECRET'),
    mailpitWebhookUsername: optionalString(env, 'MAILPIT_WEBHOOK_USERNAME', ''),
    mailpitWebhookPassword: optionalString(env, 'MAILPIT_WEBHOOK_PASSWORD', ''),
    grafanaUrl: optionalString(env, 'GRAFANA_URL', 'https://fohte.grafana.net'),
    grafanaApiToken: optionalString(env, 'GRAFANA_API_TOKEN', ''),
    slackBotToken: requireString(env, 'SLACK_BOT_TOKEN'),
    slackChannel: optionalString(env, 'SLACK_CHANNEL', '#infra_alert'),
    slackActivityChannel: optionalString(
      env,
      'SLACK_ACTIVITY_CHANNEL',
      '#activity',
    ),
    tqApiUrl: requireString(env, 'TQ_API_URL'),
    tqWebUrl: optionalString(env, 'TQ_WEB_URL', 'https://tq.fohte.net'),
    port: optionalInt(env, 'PORT', 8080, { min: 1, max: 65_535 }),
    ciAlertRules: parseCiAlertRules(env['GITHUB_CI_ALERT_RULES'] ?? '[]'),
    octoStsUrl: requireString(env, 'OCTO_STS_URL'),
    octoStsScope: requireString(env, 'OCTO_STS_SCOPE'),
    octoStsIdentity: requireString(env, 'OCTO_STS_IDENTITY'),
    infraOctoStsIdentity: optionalString(env, 'OCTO_STS_INFRA_IDENTITY', ''),
    octoStsSaTokenPath: optionalString(
      env,
      'OCTO_STS_SA_TOKEN_PATH',
      '/var/run/secrets/tokens/octo-sts-token',
    ),
  }).andThen((f) => {
    const mailpitConfigValues = [
      f.mailpitWebhookUsername,
      f.mailpitWebhookPassword,
      f.infraOctoStsIdentity,
    ]
    const mailpitConfigured = mailpitConfigValues.every((value) => value !== '')
    const mailpitUnconfigured = mailpitConfigValues.every(
      (value) => value === '',
    )
    if (!mailpitConfigured && !mailpitUnconfigured) {
      return err(
        new EnvValidationError([
          'MAILPIT_WEBHOOK_USERNAME, MAILPIT_WEBHOOK_PASSWORD, and OCTO_STS_INFRA_IDENTITY must be configured together',
        ]),
      )
    }

    return ok({
      githubWebhookSecret: f.githubWebhookSecret,
      sentryWebhookSecret: f.sentryWebhookSecret,
      grafanaWebhookSecret: f.grafanaWebhookSecret,
      tqWebhookSecret: f.tqWebhookSecret,
      grafanaUrl: f.grafanaUrl,
      grafanaApiToken: f.grafanaApiToken,
      slackBotToken: f.slackBotToken,
      slackChannel: f.slackChannel,
      slackActivityChannel: f.slackActivityChannel,
      tqApiUrl: f.tqApiUrl,
      tqWebUrl: f.tqWebUrl,
      port: f.port,
      ciAlertRules: f.ciAlertRules,
      octoSts: {
        url: f.octoStsUrl,
        scope: f.octoStsScope,
        identity: f.octoStsIdentity,
        saTokenPath: f.octoStsSaTokenPath,
      },
      mailpit: mailpitConfigured
        ? {
            webhookUsername: f.mailpitWebhookUsername,
            webhookPassword: f.mailpitWebhookPassword,
            octoSts: {
              url: f.octoStsUrl,
              scope: INFRA_SCOPE,
              identity: f.infraOctoStsIdentity,
              saTokenPath: f.octoStsSaTokenPath,
            },
          }
        : undefined,
    })
  })
