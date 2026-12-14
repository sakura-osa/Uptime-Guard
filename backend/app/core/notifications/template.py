from app.core.logger import get_logger

log = get_logger(__name__)

from dataclasses import dataclass


@dataclass(frozen=True)
class NotificationTemplate:
    title: str
    body: str

    def render(
        self,
        context: dict,
    ) -> tuple[str, str]:

        title = self.title
        body = self.body

        for key, value in context.items():
            placeholder = "${" + key + "}"

            title = title.replace(
                placeholder,
                str(value),
            )

            body = body.replace(
                placeholder,
                str(value),
            )

        return title, body
