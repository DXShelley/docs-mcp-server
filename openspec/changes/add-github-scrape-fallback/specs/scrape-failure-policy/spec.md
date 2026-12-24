# Spec Delta

## REMOVED Requirements

### Requirement: Refresh Deletions Do Not Count As Failures

**Reason**: The absence rule now covers non-root pages in both normal crawls and refreshes, replacing the refresh-only rule and its former non-refresh failure scenario.
**Migration**: Use Absent Child Pages Do Not Count As Failures below. Keep existing refresh-deletion handling, and change normal child-page 404 assertions from terminal failure to absence. Root-page error behavior is unchanged.

## ADDED Requirements

### Requirement: Absent Child Pages Do Not Count As Failures

The scraper SHALL exclude expected page deletions detected during refresh from child-page failure-rate accounting. A non-root page returning `NOT_FOUND` during a normal crawl SHALL also be treated as an absent page rather than a terminal child-page failure. Root-page handling SHALL continue to follow Root Page Failures Abort Immediately.

#### Scenario: Refresh deletion does not increase failure rate
- **WHEN** a refresh crawl encounters a child page that returns `NOT_FOUND`
- **THEN** the scraper SHALL mark the page as deleted without incrementing the child-page failure counter

#### Scenario: Refresh cleanup alone cannot trip the threshold
- **WHEN** a refresh crawl processes multiple deleted child pages and no terminal child-page processing failures occur
- **THEN** the scraper SHALL not abort due to the child-page failure threshold

#### Scenario: Non-refresh not found is an absent child page
- **WHEN** a normal crawl encounters a non-root page that returns `NOT_FOUND`
- **THEN** the scraper SHALL report that page as absent without incrementing the child-page failure counter or its completed-attempt denominator
- **AND** the absence SHALL NOT cause an otherwise complete collection to be refused publication
