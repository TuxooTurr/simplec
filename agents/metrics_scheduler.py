"""
Асинхронный планировщик отправки метрик в Kafka.
Синглтон — создаётся один раз при старте FastAPI через lifespan.

Требует --workers 1 (один asyncio event loop = один планировщик без дублей).
"""

import asyncio
import logging
from typing import Optional

logger = logging.getLogger(__name__)


class MetricsScheduler:

    def __init__(self):
        self._tasks: dict[int, asyncio.Task] = {}

    # ── Public API ────────────────────────────────────────────────────────────

    async def start_metric(self, metric_id: int) -> None:
        """Запустить задачу отправки для метрики (идемпотентно)."""
        existing = self._tasks.get(metric_id)
        if existing and not existing.done():
            return
        task = asyncio.create_task(
            self._run_metric(metric_id),
            name=f"metric_{metric_id}",
        )
        self._tasks[metric_id] = task
        logger.info(f"[Scheduler] started metric_id={metric_id}")

    async def stop_metric(self, metric_id: int) -> None:
        """Остановить задачу для метрики."""
        task = self._tasks.pop(metric_id, None)
        if task and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=5.0)
            except (asyncio.CancelledError, asyncio.TimeoutError):
                pass
        logger.info(f"[Scheduler] stopped metric_id={metric_id}")

    async def start_all(self) -> None:
        """Загрузить все активные метрики из БД и запустить задачи."""
        metric_ids = await asyncio.to_thread(self._load_active_metric_ids)
        for mid in metric_ids:
            await self.start_metric(mid)
        logger.info(f"[Scheduler] start_all: {len(metric_ids)} metrics")

    async def stop_all(self) -> None:
        """Остановить все задачи."""
        ids = list(self._tasks.keys())
        for mid in ids:
            await self.stop_metric(mid)
        logger.info(f"[Scheduler] stop_all: {len(ids)} metrics")

    def running_ids(self) -> list[int]:
        """ID метрик с живыми задачами."""
        return [mid for mid, t in self._tasks.items() if not t.done()]

    # ── Internal ──────────────────────────────────────────────────────────────

    @staticmethod
    def _load_active_metric_ids() -> list[int]:
        from db.postgres import SessionLocal
        from db.metrics_models import TestMetric, TestSystem
        db = SessionLocal()
        try:
            rows = (
                db.query(TestMetric.id)
                .join(TestSystem, TestMetric.test_system_id == TestSystem.id)
                .filter(TestMetric.is_active == True, TestSystem.is_active == True)
                .all()
            )
            return [r[0] for r in rows]
        finally:
            db.close()

    async def _run_metric(self, metric_id: int) -> None:
        """
        Основной цикл метрики:
          1. Отправить сообщения в Kafka — первая отправка сразу после включения
          2. Получить период из БД, спать period_sec секунд
          3. Повторить
        """
        while True:
            await self._send_once(metric_id)
            period_sec = await asyncio.to_thread(self._get_period, metric_id)
            if period_sec is None:
                logger.warning(f"[Scheduler] metric_id={metric_id} not found, stopping")
                self._tasks.pop(metric_id, None)
                return

            try:
                await asyncio.sleep(period_sec)
            except asyncio.CancelledError:
                return

    @staticmethod
    def _get_period(metric_id: int) -> Optional[int]:
        from db.postgres import SessionLocal
        from db.metrics_models import TestMetric
        db = SessionLocal()
        try:
            m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
            return m.metric_period_sec if m else None
        finally:
            db.close()

    async def _send_once(self, metric_id: int) -> None:
        """Один цикл: сгенерировать значение → отправить в Kafka → записать лог."""
        try:
            await asyncio.to_thread(self._do_send, metric_id)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error(f"[Scheduler] metric_id={metric_id} outer error: {e}")

    @staticmethod
    def _do_send(metric_id: int) -> None:
        """Синхронная отправка — выполняется в отдельном потоке."""
        from db.postgres import SessionLocal
        from db.metrics_models import TestMetric
        from agents.metrics_sender import send_metric

        db = SessionLocal()
        try:
            m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
            if not m or not m.is_active or not m.system or not m.system.is_active:
                return
            r = send_metric(m, db)
            if not r["ok"]:
                logger.error(f"[Scheduler] metric_id={metric_id} send error: {r['error']}")
        finally:
            db.close()


# ── Singleton ─────────────────────────────────────────────────────────────────

scheduler = MetricsScheduler()
