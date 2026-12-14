# Application Settings:
  #theme
  "dark_theme": "{{dark_theme}}",
  "light_theme": "{{light_theme}}",
  
  # TODO: put them separately in sections/groups accoding to functionality 
  # Put each section in its own panel
  "show_group_icon": {{show_group_icon}},
  "show_target_icon": {{show_target_icon}},

  "enable_multi_mode": {{enable_multi_mode}},
  "enable_relaxed_mode": {{enable_relaxed_mode}},
  "enable_compact_mode": {{enable_compact_mode}},
  "enable_aggregate_mode": {{enable_aggregate_mode}},
  "default_view_mode": "{{default_view_mode}}",

  "group_default_expanded": {{group_default_expanded}},

  "default_max_blocks": {{default_max_blocks}},
  "frontend_blocks_compress_enabled": {{frontend_blocks_compress_enabled}},
  "default_max_age_minutes": {{default_max_age_minutes}},
  "drag_click_guard_ms": {{drag_click_guard_ms}},

  "show_latency_sparkline": {{show_latency_sparkline}},
  "latency_sparkline_default_expanded": {{latency_sparkline_default_expanded}},
  "latency_sparkline_show_label": {{latency_sparkline_show_label}}
  

# Runtime Config
    - DB info
    - API_url

# Application Data
    - Targets
    - Groups


# principle

                    ┌──────────────────┐
                    │   Configuration  │
                    └────────┬─────────┘
                             │
          ┌──────────────────┼──────────────────┐
          │                  │                  │
     Runtime Config     Application Data    User Preferences
          │                  │                  │
       Files / ENV              DB                 DB

Runtime Config: values the application needs to know when it is deployed.


app_settings
----------------
key
value
updated_at


User Preferences:
Theme
Language
Dashboard layout
View mode
Group expansion
Refresh interval


user_preferences
----------------
user_id
theme
view_mode
refresh_interval
...


Anything required to deploy the container belongs in ENV/config.

Anything that a running application can change through the UI belongs in the database.

User-specific UI preferences belong in localStorage or user_preferences.