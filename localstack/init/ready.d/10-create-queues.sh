#!/bin/bash
set -euo pipefail

create_fifo_queue() {
  local queue_name="$1"

  awslocal sqs create-queue \
    --queue-name "$queue_name" \
    --attributes '{"FifoQueue":"true","ContentBasedDeduplication":"true","VisibilityTimeout":"60"}'
}

echo "Creating SQS FIFO queues (one per tenant)..."
create_fifo_queue "harness-client-a.fifo"
create_fifo_queue "harness-client-b.fifo"
create_fifo_queue "harness-client-c.fifo"
echo "SQS FIFO queues are ready."
