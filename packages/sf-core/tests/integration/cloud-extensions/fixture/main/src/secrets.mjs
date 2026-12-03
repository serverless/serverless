// Reads a parameter and a secret through the Parameter Store and Secrets
// Manager extensions with the AWS SDK clients, as the docs show.
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm'
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager'

const ssm = new SSMClient({ endpoint: 'http://localhost:5333/parameterstore' })
const secrets = new SecretsManagerClient({
  endpoint: 'http://localhost:5333/secretsmanager',
})

export const handler = async () => {
  const { Parameter } = await ssm.send(
    new GetParameterCommand({ Name: process.env.PARAMETER_NAME }),
  )
  const { SecretString } = await secrets.send(
    new GetSecretValueCommand({ SecretId: process.env.SECRET_ID }),
  )
  return { parameter: Parameter.Value, secret: SecretString }
}
