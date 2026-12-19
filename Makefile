.PHONY: install test e2e audit run-api run-ui docker

install:
	python -m pip install -r backend/requirements-dev.txt
	cd frontend && npm ci

test:
	python -m pytest
	python -m ruff check backend serverless tests test_pipeline.py
	cd frontend && npm test && npm run build

e2e:
	cd frontend && npm run test:e2e

audit:
	cd frontend && npm audit --audit-level=high

run-api:
	python -m uvicorn main:app --app-dir backend --reload --port 8000

run-ui:
	cd frontend && npm run dev

docker:
	docker compose up --build
