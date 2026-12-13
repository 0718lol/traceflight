"""
Drop-in Python OpenAI / LangGraph integration with TraceFlight (zero SDK instrumentation).

1. Start TraceFlight locally:  npm start
2. Run your Python Agent with OPENAI_BASE_URL pointed at TraceFlight:
   OPENAI_BASE_URL="http://127.0.0.1:4318/v1" OPENAI_API_KEY="sk-..." python3 examples/langgraph-python.py
"""
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.getenv("OPENAI_BASE_URL", "http://127.0.0.1:4318/v1"),
    api_key=os.environ["OPENAI_API_KEY"],
)

stream = client.chat.completions.create(
    model=os.getenv("MODEL", "gpt-4o-mini"),
    stream=True,
    stream_options={"include_usage": True},
    messages=[
        {"role": "system", "content": "Be concise."},
        {"role": "user", "content": "Explain why streaming proxies must never buffer SSE."},
    ],
)

for chunk in stream:
    delta = chunk.choices[0].delta.content if chunk.choices else None
    if delta:
        print(delta, end="", flush=True)
print("\n\nInspect trace at http://127.0.0.1:4319")
