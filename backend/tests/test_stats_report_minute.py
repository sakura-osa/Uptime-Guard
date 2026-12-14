from app.db.models.stats import StatMinutely
from app.services.stats_report_service import ReportGranularity, _DIRECT_TABLES


def test_minute_report_granularity_reads_stat_minutely():
    assert ReportGranularity("minute") is ReportGranularity.MINUTE
    assert _DIRECT_TABLES[ReportGranularity.MINUTE] is StatMinutely
