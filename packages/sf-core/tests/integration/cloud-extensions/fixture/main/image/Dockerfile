FROM public.ecr.aws/lambda/nodejs:24

# The Cloud Extensions runtime, as the docs show
COPY --from=public.ecr.aws/aws-cloudextensions/cloudextensions-runtime:latest /usr/local/bin/aws-cloudx-rt /opt/extensions/aws-cloudx-rt

COPY handler.mjs ${LAMBDA_TASK_ROOT}/

CMD ["handler.handler"]
