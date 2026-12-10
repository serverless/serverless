import writeServiceOutputs from '../../../cli/write-service-outputs.js'
import validate from '../lib/validate.js'
import getStackInfo from './get-stack-info.js'
import getResourceCount from './get-resource-count.js'
import getApiKeyValues from './get-api-key-values.js'
import display from './display.js'
import { formatOutboundIps, getOutboundIps } from './outbound-ips.js'
import { writeText } from '@serverless/util'

class AwsInfo {
  isDeployCommand() {
    return this.serverless.processedInput.commands.join(' ') === 'deploy'
  }

  /**
   * The Elastic IP addresses of web apps and sandboxes, as
   * `gatheredData.info.outboundIps` (only in a service that has a connector
   * with Elastic IPs, so `info --json` stays as it was for every other
   * service).
   */
  async gatherOutboundIps() {
    const outboundIps = await getOutboundIps({
      serverless: this.serverless,
      provider: this.provider,
      log: this.logger,
    })
    // After a deploy pruned every earlier version of a connector, its other
    // addresses are being released, not used
    const latestOnly = this.serverless.networkConnectorsWithLatestVersionOnly
    const listed = outboundIps.map(({ earlierAddresses, ...entry }) =>
      earlierAddresses && !latestOnly?.has(`${entry.type}:${entry.name}`)
        ? { ...entry, earlierAddresses }
        : entry,
    )
    if (listed.length) this.gatheredData.info.outboundIps = listed
  }

  displayOutboundIps() {
    const outboundIps = this.gatheredData?.info?.outboundIps
    if (!outboundIps?.length) return
    this.serverless.serviceOutputs.set(
      'outbound ips',
      formatOutboundIps(outboundIps),
    )
  }

  constructor(serverless, options, pluginUtils) {
    this.serverless = serverless
    this.logger = pluginUtils.log
    this.loggerStyle = pluginUtils.style
    this.progress = pluginUtils.progress
    this.provider = this.serverless.getProvider('aws')
    this.options = options || {}
    Object.assign(
      this,
      validate,
      getStackInfo,
      getResourceCount,
      getApiKeyValues,
      display,
    )

    this.commands = {
      aws: {
        type: 'entrypoint',
        commands: {
          info: {
            lifecycleEvents: [
              'validate',
              'gatherData',
              'displayServiceInfo',
              'displayApiKeys',
              'displayEndpoints',
              'displayFunctions',
              'displayLayers',
              'displayAgents',
              'displayStackOutputs',
            ],
          },
        },
      },
    }

    this.hooks = {
      'info:info': async () => this.serverless.pluginManager.spawn('aws:info'),
      'deploy:deploy': async () =>
        this.serverless.pluginManager.spawn('aws:info'),
      'before:aws:info:validate': () => {
        this.progress.notice('Fetching service information')
        const isDeployCommand =
          this.serverless.processedInput.commands.join(' ') === 'deploy'
        if (!isDeployCommand) return
      },
      'aws:info:validate': async () => this.validate(),
      'aws:info:gatherData': async () => {
        await this.getStackInfo()
        await this.getResourceCount()
        await this.getApiKeyValues()
        // A deploy lists the addresses at the end, once old connector
        // versions are pruned (before:deploy:finalize)
        if (!this.isDeployCommand()) await this.gatherOutboundIps()
      },
      'aws:info:displayServiceInfo': async () => this.displayServiceInfo(),
      'aws:info:displayApiKeys': async () => this.displayApiKeys(),
      'aws:info:displayEndpoints': async () => {
        await this.displayEndpoints()
        this.displayOutboundIps()
      },
      'before:deploy:finalize': async () => {
        if (!this.gatheredData) return
        await this.gatherOutboundIps()
        this.displayOutboundIps()
      },
      'aws:info:displayFunctions': async () => this.displayFunctions(),
      'aws:info:displayLayers': async () => this.displayLayers(),
      'aws:info:displayAgents': async () => this.displayAgents(),
      'aws:info:displayStackOutputs': async () => this.displayStackOutputs(),
      'after:aws:info:gatherData': () => {
        if (this.gatheredData && this.gatheredData.info.resourceCount >= 450) {
          this.logger.warning(
            `You have ${
              this.gatheredData.info.resourceCount
            } resources in your service. CloudFormation has a hard limit of 500 resources in a service. For advice on avoiding this limit, check out this link: ${this.loggerStyle.link(
              'http://slss.io/2q2',
            )}.`,
          )
        }
      },
      finalize: () => {
        this.progress.remove()
        if (this.serverless.processedInput.commands.join(' ') !== 'info') return
        if (options?.json) {
          writeText(
            JSON.stringify(
              { ...this.gatheredData, ...this.serverless.servicePluginOutputs },
              null,
              2,
            ),
          )
          return
        }
        writeServiceOutputs(
          this.serverless.serviceOutputs,
          this.gatheredData,
          this.options,
        )
        writeServiceOutputs(
          this.serverless.servicePluginOutputs,
          this.gatheredData,
          this.options,
        )
      },
    }
  }
}

export default AwsInfo
