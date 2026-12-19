#!/bin/bash
set -euo pipefail

# Main queues and their dead-letter queues (D29, D30, tenants.md §5).
# A message received 5 times without being deleted moves to the dead-letter queue (D30).
MAX_RECEIVE_COUNT=5

create_fifo_queue() {
  local queue_name="$1"

  awslocal sqs create-queue \
    --queue-name "$queue_name" \
    --attributes '{"FifoQueue":"true","ContentBasedDeduplication":"true","VisibilityTimeout":"60"}' \
    >/dev/null
}

queue_arn() {
  local queue_name="$1"
  local queue_url
  queue_url="$(awslocal sqs get-queue-url --queue-name "$queue_name" --query QueueUrl --output text)"
  awslocal sqs get-queue-attributes \
    --queue-url "$queue_url" \
    --attribute-names QueueArn \
    --query Attributes.QueueArn \
    --output text
}

create_main_queue_with_dlq() {
  local queue_name="$1"
  local dlq_name="${queue_name%.fifo}-dlq.fifo"

  create_fifo_queue "$dlq_name"
  create_fifo_queue "$queue_name"

  local dlq_arn queue_url
  dlq_arn="$(queue_arn "$dlq_name")"
  queue_url="$(awslocal sqs get-queue-url --queue-name "$queue_name" --query QueueUrl --output text)"
  awslocal sqs set-queue-attributes \
    --queue-url "$queue_url" \
    --attributes "{\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"$dlq_arn\\\",\\\"maxReceiveCount\\\":\\\"$MAX_RECEIVE_COUNT\\\"}\"}"
}

echo "Creating SQS FIFO queues (one per tenant, each with a dead-letter queue)..."
create_main_queue_with_dlq "harness-client-a.fifo"
create_main_queue_with_dlq "harness-client-b.fifo"
create_main_queue_with_dlq "harness-client-c.fifo"
echo "SQS FIFO queues are ready."
