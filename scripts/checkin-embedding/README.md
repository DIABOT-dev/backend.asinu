# Asinu check-in embedding service

From the backend repository:

```sh
npm run db:migrate
python3.12 -m venv "$HOME/.cache/asinu/checkin-embedding/venv"
embedding_python="$HOME/.cache/asinu/checkin-embedding/venv/bin/python"
"$embedding_python" -m pip install -r scripts/checkin-embedding/requirements.txt
"$embedding_python" scripts/checkin-embedding/serve.py --download
"$embedding_python" scripts/checkin-embedding/serve.py
```

Python serves the pinned multilingual model on `127.0.0.1:3312`. The service computes similarity locally in memory. PostgreSQL stores reviewed question sets generated from supported area keys and language settings. The Node backend can still reuse sets by area when the ranking process is unavailable.
